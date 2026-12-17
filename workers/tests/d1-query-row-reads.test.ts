/// <reference types="vite/client" />
/**
 * Equivalence tests and D1 row-read measurements for the three query optimizations
 * in workers/src/db/client.ts:
 *   1. getPersonalizedFeedEvents candidate query
 *   2. getSinceLastSeenEvents (changed-id bound + short-circuit when caught up)
 *   3. getRecentActiveEvents(5) (7-day window + fallback)
 *
 * Runs against isolated local D1 (Miniflare). Never touches remote/production D1.
 */
import { describe, it, expect, beforeAll } from 'vitest';
// @ts-expect-error -- untyped pool runtime module
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { DbClient } from '../src/db/client';
import { getEventFreshness } from '../src/utils/freshness';
import { eventCategory } from '../src/utils/categories';
import { capSeverity } from '../src/utils/severity';
import { rankEvents, type FollowContext, type RankingEvent, type RankingFreshness } from '../src/utils/ranking';
import { evaluateEventDelta } from '../src/utils/change-engine';
import type { PersonalizedFeedItem, PersonalizedFeedResult, SinceLastSeenFeedResult, SinceLastSeenInfo } from '../src/types';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;

const NOW = 1_790_000_000;
const SEVEN_DAYS = 7 * 86400;

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

async function resetSchema(): Promise<void> {
  const dropOrder = [
    'user_event_reads',
    'user_follows',
    'users',
    'event_claim_comparisons',
    'event_narrative_deltas',
    'event_briefs',
    'article_topics',
    'article_events',
    'articles_raw',
    'events',
  ];
  for (const tbl of dropOrder) {
    await DB.prepare(`DELETE FROM ${tbl}`).run();
  }
}

async function initSchema(): Promise<void> {
  for (const stmt of splitSql(schemaSql)) {
    await DB.prepare(stmt).run();
  }
}

function instrumentRowsRead(baseDb: D1Database) {
  const stats = { queries: [] as string[], rowsRead: 0 };
  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const record = (meta: unknown) => {
      const rr = Number((meta as { rows_read?: number } | undefined)?.rows_read ?? 0);
      stats.rowsRead += rr;
    };
    return {
      bind: (...values: unknown[]) => wrapStmt(stmt.bind(...values), sql),
      first: async <T>(colName?: string) => {
        stats.queries.push(sql);
        // D1 .first() omits meta.rows_read on some builds, so execute via .all() for SELECTs.
        if (/^\s*SELECT\b/i.test(sql)) {
          const res = await stmt.all<Record<string, unknown>>();
          record(res.meta);
          const row = res.results?.[0];
          if (!row) return null;
          return (colName !== undefined ? row[colName] : row) as T;
        }
        return colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>();
      },
      all: async <T>() => {
        stats.queries.push(sql);
        const res = await stmt.all<T>();
        record(res.meta);
        return res;
      },
      raw: async <T>(options?: { columnNames?: boolean }) => {
        stats.queries.push(sql);
        return options ? stmt.raw<T>(options as any) : stmt.raw<T>();
      },
      run: async () => {
        stats.queries.push(sql);
        const res = await stmt.run();
        record(res.meta);
        return res;
      },
    } as unknown as D1PreparedStatement;
  };

  const db = {
    prepare: (sql: string) => wrapStmt(baseDb.prepare(sql), sql),
    batch: baseDb.batch.bind(baseDb),
  } as unknown as D1Database;

  return { db, stats };
}

// ─── Baseline (Pre-Optimization) Queries from origin/main ─────────────────

const OLD_RECENT_ACTIVE_SQL = `
  SELECT e.id, e.event_hash, e.title, e.description, e.severity
  FROM events e
  LEFT JOIN article_events ae ON e.id = ae.event_id
  LEFT JOIN articles_raw a ON ae.article_raw_id = a.id
  WHERE e.status = 'active'
  GROUP BY e.id
  ORDER BY COALESCE(MAX(a.published_at), e.created_at) DESC
  LIMIT ?1
`;

const OLD_FOR_YOU_CANDIDATE_SQL = `
  WITH active_events AS (
    SELECT
      e.id,
      e.event_hash as hash,
      e.title,
      e.description,
      e.severity,
      e.status,
      e.started_at,
      e.created_at,
      COUNT(DISTINCT ae.article_raw_id) as article_count,
      COUNT(DISTINCT a.source_id) as source_count,
      MAX(a.published_at) as last_published_at
    FROM events e
    LEFT JOIN article_events ae ON e.id = ae.event_id
    LEFT JOIN articles_raw a ON ae.article_raw_id = a.id
    WHERE e.status = 'active'
    GROUP BY e.id
  ),
  event_topics_agg AS (
    SELECT ae.event_id, GROUP_CONCAT(DISTINCT t.slug) as topic_slugs
    FROM article_events ae
    JOIN article_topics at ON ae.article_raw_id = at.article_raw_id
    JOIN topics t ON at.topic_id = t.id
    GROUP BY ae.event_id
  ),
  event_sources_agg AS (
    SELECT ae.event_id, GROUP_CONCAT(DISTINCT s.name) as source_names
    FROM article_events ae
    JOIN articles_raw a ON ae.article_raw_id = a.id
    JOIN sources s ON a.source_id = s.id
    GROUP BY ae.event_id
  ),
  event_intel_agg AS (
    SELECT event_id, MAX(version) as brief_version, MAX(updated_at) as brief_updated_at
    FROM event_briefs
    WHERE status = 'completed'
    GROUP BY event_id
  ),
  event_deltas_agg AS (
    SELECT event_id, COUNT(*) as delta_count, MAX(created_at) as delta_created_at
    FROM event_narrative_deltas
    WHERE status = 'completed'
    GROUP BY event_id
  ),
  event_claims_agg AS (
    SELECT event_id, COUNT(*) as claim_comp_count, MAX(version) as claim_version, MAX(created_at) as claim_created_at
    FROM event_claim_comparisons
    WHERE status = 'completed'
    GROUP BY event_id
  )
  SELECT
    ae.id,
    ae.hash,
    ae.title,
    ae.description,
    ae.severity,
    ae.status,
    ae.started_at,
    ae.created_at,
    ae.article_count,
    ae.source_count,
    ae.last_published_at,
    COALESCE(eta.topic_slugs, '') as topic_slugs_raw,
    COALESCE(esa.source_names, '') as source_names_raw,
    COALESCE(eia.brief_version, 0) as brief_version,
    COALESCE(eia.brief_updated_at, 0) as brief_updated_at,
    CASE WHEN eda.delta_count > 0 THEN 1 ELSE 0 END as has_narrative_delta,
    COALESCE(eda.delta_created_at, 0) as delta_created_at,
    CASE WHEN eca.claim_comp_count > 0 THEN 1 ELSE 0 END as has_claim_comparison,
    COALESCE(eca.claim_version, 0) as claim_version,
    COALESCE(eca.claim_created_at, 0) as claim_created_at
  FROM active_events ae
  LEFT JOIN event_topics_agg eta ON ae.id = eta.event_id
  LEFT JOIN event_sources_agg esa ON ae.id = esa.event_id
  LEFT JOIN event_intel_agg eia ON ae.id = eia.event_id
  LEFT JOIN event_deltas_agg eda ON ae.id = eda.event_id
  LEFT JOIN event_claims_agg eca ON ae.id = eca.event_id
  ORDER BY ae.last_published_at DESC, ae.id DESC
  LIMIT 50
`;

const OLD_SINCE_LAST_SEEN_SQL = `
  WITH user_anchor AS (
    SELECT acknowledged_through
    FROM users
    WHERE id = ?1
  ),
  event_activity AS (
    SELECT
      e.id,
      e.event_hash as hash,
      e.title,
      e.description,
      e.severity,
      e.status,
      e.started_at,
      e.created_at,
      MAX(a.published_at) as last_published_at,
      COUNT(DISTINCT ae.article_raw_id) as article_count,
      COUNT(DISTINCT a.source_id) as source_count,
      (SELECT MAX(b.version) FROM event_briefs b WHERE b.event_id = e.id AND b.status = 'completed') as brief_version,
      (SELECT MAX(b.updated_at) FROM event_briefs b WHERE b.event_id = e.id AND b.status = 'completed') as brief_updated_at,
      (SELECT MAX(nd.created_at) FROM event_narrative_deltas nd WHERE nd.event_id = e.id AND nd.status = 'completed') as delta_created_at,
      (SELECT MAX(cc.version) FROM event_claim_comparisons cc WHERE cc.event_id = e.id AND cc.status = 'completed') as claim_version,
      (SELECT MAX(cc.created_at) FROM event_claim_comparisons cc WHERE cc.event_id = e.id AND cc.status = 'completed') as claim_created_at
    FROM events e
    LEFT JOIN article_events ae ON e.id = ae.event_id
    LEFT JOIN articles_raw a ON ae.article_raw_id = a.id
    WHERE e.status = 'active'
    GROUP BY e.id
  ),
  event_cursors AS (
    SELECT
      ea.*,
      MAX(
        COALESCE(ea.last_published_at, 0),
        COALESCE(ea.started_at, ea.created_at, 0),
        COALESCE(ea.brief_updated_at, 0),
        COALESCE(ea.delta_created_at, 0),
        COALESCE(ea.claim_created_at, 0)
      ) as event_change_cursor
    FROM event_activity ea
  ),
  catch_up_candidates AS (
    SELECT
      ec.*
    FROM event_cursors ec
    CROSS JOIN user_anchor ua
    WHERE ec.event_change_cursor > ua.acknowledged_through
    ORDER BY ec.event_change_cursor DESC, ec.id DESC
    LIMIT 50
  ),
  event_topics_agg AS (
    SELECT ae.event_id, GROUP_CONCAT(DISTINCT t.slug) as topic_slugs
    FROM article_events ae
    JOIN catch_up_candidates c ON ae.event_id = c.id
    JOIN article_topics at ON ae.article_raw_id = at.article_raw_id
    JOIN topics t ON at.topic_id = t.id
    GROUP BY ae.event_id
  ),
  event_sources_agg AS (
    SELECT ae.event_id, GROUP_CONCAT(DISTINCT s.name) as source_names
    FROM article_events ae
    JOIN catch_up_candidates c ON ae.event_id = c.id
    JOIN articles_raw a ON ae.article_raw_id = a.id
    JOIN sources s ON a.source_id = s.id
    GROUP BY ae.event_id
  )
  SELECT
    c.*,
    COALESCE(eta.topic_slugs, '') as topic_slugs_raw,
    COALESCE(esa.source_names, '') as source_names_raw
  FROM catch_up_candidates c
  LEFT JOIN event_topics_agg eta ON c.id = eta.event_id
  LEFT JOIN event_sources_agg esa ON c.id = esa.event_id
  ORDER BY c.event_change_cursor DESC, c.id DESC
`;

async function runOldPersonalizedFeed(
  db: D1Database,
  userId: string,
  nowSeconds: number,
  options: { limit?: number; offset?: number } = {}
): Promise<{ result: PersonalizedFeedResult; candidateRowsRead: number }> {
  const client = new DbClient(db);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  const offset = Math.max(options.offset ?? 0, 0);
  const user = await client.getOrCreateUser(userId);
  const follows = await client.listUserFollows(userId);
  const followContext: FollowContext = {
    eventIds: new Set<string>(),
    topicSlugs: new Set<string>(),
    sourceNames: new Set<string>(),
  };
  for (const f of follows) {
    if (f.target_type === 'event') followContext.eventIds.add(f.target_id);
    else if (f.target_type === 'topic') followContext.topicSlugs.add(f.target_id.trim().toLowerCase());
    else if (f.target_type === 'source') followContext.sourceNames.add(f.target_id.trim().toLowerCase());
  }
  const user_has_follows = followContext.eventIds.size > 0 || followContext.topicSlugs.size > 0 || followContext.sourceNames.size > 0;

  const candidateRes = await db.prepare(OLD_FOR_YOU_CANDIDATE_SQL).all<any>();
  const rows = candidateRes.results ?? [];
  const candidateRowsRead = Number((candidateRes.meta as { rows_read?: number } | undefined)?.rows_read ?? 0);

  const eventIds = rows.map((r: any) => r.id);
  const readsMap = await client.getUserEventReads(userId, eventIds);
  const needsAckIds: number[] = [];
  const articlesBeforeAckMap = new Map<number, number>();
  for (const e of rows) {
    const lastPub = e.last_published_at ?? 0;
    const start = e.started_at ?? e.created_at ?? 0;
    if (lastPub <= user.acknowledged_through) articlesBeforeAckMap.set(e.id, e.article_count);
    else if (start > user.acknowledged_through) articlesBeforeAckMap.set(e.id, 0);
    else needsAckIds.push(e.id);
  }
  if (needsAckIds.length > 0) {
    const batchMap = await client.getArticlesBeforeAckBatch(needsAckIds, user.acknowledged_through);
    for (const id of needsAckIds) articlesBeforeAckMap.set(id, batchMap.get(id) ?? 0);
  }

  const deltaMap = new Map<number, SinceLastSeenInfo>();
  for (const r of rows) {
    deltaMap.set(
      r.id,
      evaluateEventDelta({
        started_at: r.started_at,
        created_at: r.created_at,
        last_published_at: r.last_published_at,
        article_count: r.article_count,
        source_count: r.source_count,
        brief_version: r.brief_version,
        brief_updated_at: r.brief_updated_at,
        delta_created_at: r.delta_created_at,
        claim_version: r.claim_version,
        claim_created_at: r.claim_created_at,
        acknowledged_through: user.acknowledged_through,
        articles_before_ack: articlesBeforeAckMap.get(r.id) ?? 0,
        user_read: readsMap.get(r.id) ?? null,
      })
    );
  }

  const candidateEvents: (RankingEvent & { title: string; description: string | null; started_at: number | null })[] = rows.map((r: any) => ({
    id: r.id,
    hash: r.hash,
    title: r.title,
    description: r.description,
    severity: capSeverity(r.severity ?? 'info', r.source_count),
    started_at: r.started_at,
    last_published_at: r.last_published_at,
    article_count: r.article_count,
    source_count: r.source_count,
    freshness: getEventFreshness(r.last_published_at, r.article_count, nowSeconds),
    brief_version: r.brief_version,
    has_narrative_delta: r.has_narrative_delta === 1,
    has_claim_comparison: r.has_claim_comparison === 1,
    topic_slugs: r.topic_slugs_raw ? r.topic_slugs_raw.split(',').map((s: string) => s.trim()).filter(Boolean) : [],
    source_names: r.source_names_raw ? r.source_names_raw.split(',').map((s: string) => s.trim()).filter(Boolean) : [],
  }));

  const ranked = rankEvents(candidateEvents, followContext, nowSeconds);
  const fallback_applied = user_has_follows && !ranked.some(r => r.follow_score > 0);
  const paginated = ranked.slice(offset, offset + limit);

  const items: PersonalizedFeedItem[] = paginated.map(r => ({
    id: r.event.id,
    hash: r.event.hash,
    title: r.event.title,
    description: r.event.description,
    severity: r.event.severity ?? 'info',
    freshness: r.event.freshness,
    category: eventCategory(r.event.title),
    article_count: r.event.article_count,
    source_count: r.event.source_count,
    started_at: r.event.started_at,
    last_published_at: r.event.last_published_at,
    topics: r.event.topic_slugs,
    sources: r.event.source_names,
    brief_version: r.event.brief_version,
    has_narrative_delta: r.event.has_narrative_delta,
    has_claim_comparison: r.event.has_claim_comparison,
    score: r.score,
    rank_reasons: r.rank_reasons,
    since_last_seen: deltaMap.get(r.event.id),
  }));

  let unread_event_count = 0;
  let updated_event_count = 0;
  for (const delta of deltaMap.values()) {
    if (delta.change_type === 'NEW_EVENT') unread_event_count++;
    else if (delta.has_updates) updated_event_count++;
  }

  return {
    candidateRowsRead,
    result: {
      items,
      meta: {
        total: ranked.length,
        limit,
        offset,
        user_has_follows,
        fallback_applied,
        acknowledged_through: user.acknowledged_through,
        unread_event_count,
        updated_event_count,
        all_caught_up: unread_event_count === 0 && updated_event_count === 0,
      },
    },
  };
}

async function runOldSinceLastSeen(
  db: D1Database,
  userId: string,
  nowSeconds: number,
  options: { limit?: number; offset?: number } = {}
): Promise<{ result: SinceLastSeenFeedResult; queryRowsRead: number }> {
  const client = new DbClient(db);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  const offset = Math.max(options.offset ?? 0, 0);
  const user = await client.getOrCreateUser(userId);
  const follows = await client.listUserFollows(userId);
  const followContext: FollowContext = {
    eventIds: new Set<string>(),
    topicSlugs: new Set<string>(),
    sourceNames: new Set<string>(),
  };
  for (const f of follows) {
    if (f.target_type === 'event') followContext.eventIds.add(f.target_id);
    else if (f.target_type === 'topic') followContext.topicSlugs.add(f.target_id.trim().toLowerCase());
    else if (f.target_type === 'source') followContext.sourceNames.add(f.target_id.trim().toLowerCase());
  }

  const res = await db.prepare(OLD_SINCE_LAST_SEEN_SQL).bind(userId).all<any>();
  const rows = res.results ?? [];
  const queryRowsRead = Number((res.meta as { rows_read?: number } | undefined)?.rows_read ?? 0);

  if (rows.length === 0) {
    return {
      queryRowsRead,
      result: {
        items: [],
        meta: {
          total_changed_events: 0,
          acknowledged_through: user.acknowledged_through,
          all_caught_up: true,
          limit,
          offset,
        },
      },
    };
  }

  const eventIds = rows.map((r: any) => r.id);
  const readsMap = await client.getUserEventReads(userId, eventIds);
  const needsAckIds: number[] = [];
  const articlesBeforeAckMap = new Map<number, number>();
  for (const e of rows) {
    const lastPub = e.last_published_at ?? 0;
    const start = e.started_at ?? e.created_at ?? 0;
    if (lastPub <= user.acknowledged_through) articlesBeforeAckMap.set(e.id, e.article_count);
    else if (start > user.acknowledged_through) articlesBeforeAckMap.set(e.id, 0);
    else needsAckIds.push(e.id);
  }
  if (needsAckIds.length > 0) {
    const batchMap = await client.getArticlesBeforeAckBatch(needsAckIds, user.acknowledged_through);
    for (const id of needsAckIds) articlesBeforeAckMap.set(id, batchMap.get(id) ?? 0);
  }

  const changedCandidates: (PersonalizedFeedItem & { event_change_cursor: number })[] = [];
  for (const r of rows) {
    const topic_slugs = r.topic_slugs_raw ? r.topic_slugs_raw.split(',').map((s: string) => s.trim()).filter(Boolean) : [];
    const source_names = r.source_names_raw ? r.source_names_raw.split(',').map((s: string) => s.trim()).filter(Boolean) : [];
    const deltaInfo = evaluateEventDelta({
      started_at: r.started_at,
      created_at: r.created_at,
      last_published_at: r.last_published_at,
      article_count: r.article_count,
      source_count: r.source_count,
      brief_version: r.brief_version ?? 0,
      brief_updated_at: r.brief_updated_at,
      delta_created_at: r.delta_created_at,
      claim_version: r.claim_version ?? 0,
      claim_created_at: r.claim_created_at,
      acknowledged_through: user.acknowledged_through,
      articles_before_ack: articlesBeforeAckMap.get(r.id) ?? 0,
      user_read: readsMap.get(r.id) ?? null,
    });
    if (deltaInfo.change_type !== null) {
      changedCandidates.push({
        id: r.id,
        hash: r.hash,
        title: r.title,
        description: r.description,
        severity: capSeverity(r.severity ?? 'info', r.source_count),
        freshness: getEventFreshness(r.last_published_at, r.article_count, nowSeconds),
        category: eventCategory(r.title),
        article_count: r.article_count,
        source_count: r.source_count,
        started_at: r.started_at,
        last_published_at: r.last_published_at,
        topics: topic_slugs,
        sources: source_names,
        brief_version: r.brief_version ?? 0,
        has_narrative_delta: (r.delta_created_at ?? 0) > 0,
        has_claim_comparison: (r.claim_created_at ?? 0) > 0,
        score: 0,
        rank_reasons: [],
        since_last_seen: deltaInfo,
        event_change_cursor: r.event_change_cursor,
      });
    }
  }

  const rankingEvents: RankingEvent[] = changedCandidates.map(c => ({
    id: c.id,
    hash: c.hash,
    severity: c.severity,
    last_published_at: c.last_published_at,
    article_count: c.article_count,
    source_count: c.source_count,
    freshness: c.freshness as RankingFreshness,
    brief_version: c.brief_version,
    has_narrative_delta: c.has_narrative_delta,
    has_claim_comparison: c.has_claim_comparison,
    topic_slugs: c.topics,
    source_names: c.sources,
  }));

  const ranked = rankEvents(rankingEvents, followContext, nowSeconds);
  const scoreMap = new Map(ranked.map(r => [r.event.id, { score: r.score, rank_reasons: r.rank_reasons }]));
  for (const item of changedCandidates) {
    const s = scoreMap.get(item.id);
    if (s) {
      item.score = s.score;
      item.rank_reasons = s.rank_reasons;
    }
  }
  changedCandidates.sort((a, b) => (b.event_change_cursor !== a.event_change_cursor ? b.event_change_cursor - a.event_change_cursor : b.id - a.id));

  const totalChanged = changedCandidates.length;
  const paginated = changedCandidates.slice(offset, offset + limit).map(({ event_change_cursor: _c, ...rest }) => rest);

  return {
    queryRowsRead,
    result: {
      items: paginated,
      meta: {
        total_changed_events: totalChanged,
        acknowledged_through: user.acknowledged_through,
        all_caught_up: totalChanged === 0,
        limit,
        offset,
      },
    },
  };
}

// ─── 1. Edge-Case Equivalence Tests ──────────────────────────────────────

describe('D1 query optimization equivalence — edge cases (local D1)', () => {
  beforeAll(async () => {
    await initSchema();
  });

  it('no events: returns identical empty results across all three queries', async () => {
    await resetSchema();
    const client = new DbClient(DB);

    const oldRecent = (await DB.prepare(OLD_RECENT_ACTIVE_SQL).bind(5).all()).results;
    const newRecent = await client.getRecentActiveEvents(5, NOW);
    expect(newRecent).toEqual(oldRecent);
    expect(newRecent).toEqual([]);

    const oldForYou = await runOldPersonalizedFeed(DB, 'empty-user', NOW);
    const newForYou = await client.getPersonalizedFeedEvents('empty-user', NOW);
    expect(newForYou).toEqual(oldForYou.result);
    expect(newForYou.items).toEqual([]);

    const oldSls = await runOldSinceLastSeen(DB, 'empty-user-sls', NOW);
    const newSls = await client.getSinceLastSeenEvents('empty-user-sls', NOW);
    expect(newSls).toEqual(oldSls.result);
    expect(newSls.items).toEqual([]);
    expect(newSls.meta.all_caught_up).toBe(true);
  });

  it('fewer than 5 events in 7-day window: fallback fills from older active events identically', async () => {
    await resetSchema();
    // 2 recent events (< 5), 6 older events (> 7d ago), 2 resolved events that must be ignored
    const rows = [
      { id: 1, ts: NOW - 3600, status: 'active', withArticle: true },
      { id: 2, ts: NOW - 7200, status: 'active', withArticle: true },
      { id: 3, ts: NOW - SEVEN_DAYS - 100, status: 'active', withArticle: true },
      { id: 4, ts: NOW - SEVEN_DAYS - 200, status: 'active', withArticle: true },
      { id: 5, ts: NOW - SEVEN_DAYS - 300, status: 'active', withArticle: true },
      { id: 6, ts: NOW - SEVEN_DAYS - 400, status: 'active', withArticle: false },
      { id: 7, ts: NOW - SEVEN_DAYS - 500, status: 'active', withArticle: true },
      { id: 8, ts: NOW - 100, status: 'resolved', withArticle: true },
    ];
    for (const r of rows) {
      await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (?1, ?2, ?3, 'D', 'medium', ?4, ?5, ?4)")
        .bind(r.id, `h-${r.id}`, `Event ${r.id}`, r.ts, r.status).run();
      if (r.withArticle) {
        await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (?1, ?2, 1, 'A', 'https://t.test/a', ?3, 'processed')")
          .bind(r.id, `ext-${r.id}`, r.ts).run();
        await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(r.id, r.id).run();
      }
    }

    const client = new DbClient(DB);
    const oldRecent = (await DB.prepare(OLD_RECENT_ACTIVE_SQL).bind(5).all()).results;
    const newRecent = await client.getRecentActiveEvents(5, NOW);
    expect(newRecent).toEqual(oldRecent);
    expect(newRecent.map((e) => e.id)).toEqual([1, 2, 3, 4, 5]);

    const oldForYou = await runOldPersonalizedFeed(DB, 'user-few', NOW);
    const newForYou = await client.getPersonalizedFeedEvents('user-few', NOW);
    expect(newForYou).toEqual(oldForYou.result);
    expect(newForYou.items).toHaveLength(7);
  });

  it('fewer than 5 total events in DB: returns all available active events identically', async () => {
    await resetSchema();
    for (const id of [1, 2]) {
      await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (?1, ?2, ?3, 'D', 'info', ?4, 'active', ?4)")
        .bind(id, `h-${id}`, `E${id}`, NOW - SEVEN_DAYS - id * 1000).run();
      await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (?1, ?2, 1, 'A', 'https://t.test/a', ?3, 'processed')")
        .bind(id, `ext-${id}`, NOW - SEVEN_DAYS - id * 1000).run();
      await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(id, id).run();
    }

    const client = new DbClient(DB);
    const oldRecent = (await DB.prepare(OLD_RECENT_ACTIVE_SQL).bind(5).all()).results;
    const newRecent = await client.getRecentActiveEvents(5, NOW);
    expect(newRecent).toEqual(oldRecent);
    expect(newRecent).toHaveLength(2);
  });

  it('preserves recent 0-article/null-published_at events and exact tie-breaking in getRecentActiveEvents(5)', async () => {
    await resetSchema();
    // 6 events in 7-day window, with ties and both 0-article and NULL-published_at recent events
    const spec = [
      { id: 1, pub: NOW - 200, created: NOW - 200, mode: 'dated' },
      { id: 2, pub: NOW - 200, created: NOW - 200, mode: 'dated' },
      { id: 3, pub: null, created: NOW - 200, mode: 'empty' }, // 0 articles, recent created_at
      { id: 4, pub: null, created: NOW - 150, mode: 'null_pub' }, // article with NULL published_at
      { id: 5, pub: NOW - 200, created: NOW - 200, mode: 'dated' },
      { id: 6, pub: NOW - 500, created: NOW - 500, mode: 'dated' },
      // Old dated article but recent created_at: must use MAX(published_at) = old, NOT created_at!
      { id: 7, pub: NOW - 10 * 86400, created: NOW - 50, mode: 'dated' },
    ];
    for (const s of spec) {
      await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (?1, ?2, ?3, 'D', 'medium', ?4, 'active', ?4)")
        .bind(s.id, `h-${s.id}`, `E${s.id}`, s.created).run();
      if (s.mode !== 'empty') {
        await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (?1, ?2, 1, 'A', 'https://t.test/a', ?3, 'processed')")
          .bind(s.id, `ext-${s.id}`, s.pub).run();
        await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(s.id, s.id).run();
      }
    }

    const client = new DbClient(DB);
    const oldRecent = (await DB.prepare(OLD_RECENT_ACTIVE_SQL).bind(5).all()).results;
    const newRecent = await client.getRecentActiveEvents(5, NOW);
    expect(newRecent).toEqual(oldRecent);
    expect(newRecent.map((e) => e.id)).toEqual([4, 1, 2, 3, 5]);
  });

  it('new user, caught-up user, and user with updates across all change signals match old output identically', async () => {
    await resetSchema();
    const ack = NOW - 3600;
    await DB.prepare("INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES ('u-caught-up', ?1, ?1, ?2)")
      .bind(NOW, NOW + 1000).run();
    await DB.prepare("INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES ('u-updates', ?1, ?1, ?2)")
      .bind(NOW - 7200, ack).run();
    await DB.prepare("INSERT INTO user_follows (user_id, target_type, target_id, created_at) VALUES ('u-updates', 'topic', 'cybersecurity', ?1), ('u-updates', 'source', 'TechCrunch', ?1), ('u-updates', 'event', 'h-2', ?1)")
      .bind(NOW - 7200).run();

    // Event 1: NEW_EVENT (started_at > ack), multi-source, multi-topic, cross-window articles
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (1, 'h-1', 'OpenAI Model Launch', 'D1', 'critical', ?1, 'active', ?1)")
      .bind(ack + 600).run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (101, 'x101', 1, 'A1', 'https://t.test/101', ?1, 'processed'), (102, 'x102', 2, 'A2', 'https://t.test/102', ?2, 'processed')")
      .bind(ack + 700, NOW - 15 * 86400).run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (101, 1), (102, 1)').run();
    await DB.prepare('INSERT INTO article_topics (article_raw_id, topic_id) VALUES (101, 1), (102, 2)').run();

    // Event 2: NARRATIVE_EVOLVED (started before ack, brief v2 updated after ack)
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (2, 'h-2', 'Cloud Outage Report', 'D2', 'warning', ?1, 'active', ?1)")
      .bind(ack - 3600).run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (201, 'x201', 1, 'B1', 'https://t.test/201', ?1, 'processed')")
      .bind(ack - 1800).run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (201, 2)').run();
    await DB.prepare('INSERT INTO article_topics (article_raw_id, topic_id) VALUES (201, 3)').run();
    await DB.prepare("INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, version, status, created_at, updated_at) VALUES (2, '{}', 'fp2', '[201]', 1, 1, 2, 'completed', ?1, ?1)")
      .bind(ack + 300).run();
    await DB.prepare("INSERT INTO event_narrative_deltas (event_id, previous_version, current_version, content, article_fingerprint, status, created_at, updated_at) VALUES (2, 1, 2, '{}', 'fp2', 'completed', ?1, ?1)")
      .bind(ack + 300).run();

    // Event 3: CROSS_SOURCE_PERSPECTIVE (started before ack, 2 sources, claim comparison after ack)
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (3, 'h-3', 'Chip Supply Shift', 'D3', 'info', ?1, 'active', ?1)")
      .bind(ack - 7200).run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (301, 'x301', 1, 'C1', 'https://t.test/301', ?1, 'processed'), (302, 'x302', 2, 'C2', 'https://t.test/302', ?1, 'processed')")
      .bind(ack - 3600).run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (301, 3), (302, 3)').run();
    await DB.prepare("INSERT INTO event_claim_comparisons (event_id, version, content, article_fingerprint, status, created_at, updated_at) VALUES (3, 1, '[]', 'fp3', 'completed', ?1, ?1)")
      .bind(ack + 400).run();

    // Event 4: Already read by u-updates -> must be filtered out identically
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (4, 'h-4', 'Already Read Update', 'D4', 'info', ?1, 'active', ?1)")
      .bind(ack - 7200).run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (401, 'x401', 1, 'D1', 'https://t.test/401', ?1, 'processed')")
      .bind(ack + 100).run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (401, 4)').run();
    await DB.prepare("INSERT INTO user_event_reads (user_id, event_id, read_at, seen_article_count, seen_brief_version, seen_narrative_version, seen_claim_version) VALUES ('u-updates', 4, ?1, 1, 1, 0, 0)")
      .bind(ack + 200).run();

    // Event 5: Generating (non-completed) brief after ack must NOT surface as a change
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (5, 'h-5', 'Unchanged Old Event', 'D5', 'info', ?1, 'active', ?1)")
      .bind(ack - 10000).run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (501, 'x501', 1, 'E1', 'https://t.test/501', ?1, 'processed')")
      .bind(ack - 9000).run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (501, 5)').run();
    await DB.prepare("INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, version, status, created_at, updated_at) VALUES (5, '{}', 'fp5', '[501]', 1, 1, 2, 'generating', ?1, ?1)")
      .bind(ack + 500).run();

    // Event 6: started_at IS NULL, created_at > ack (falls back to created_at)
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (6, 'h-6', 'Null Start Event', 'D6', 'info', NULL, 'active', ?1)")
      .bind(ack + 50).run();

    const client = new DbClient(DB);

    // 1) New user: short-circuits without touching user_follows / articles_raw / article_events
    const newUserId = 'brand-new-visitor-edge';
    const oldNewSls = await runOldSinceLastSeen(DB, newUserId, NOW);
    const { db: countedNewDb, stats: newVisitorStats } = instrumentRowsRead(DB);
    const newVisitorSls = await new DbClient(countedNewDb).getSinceLastSeenEvents(newUserId, NOW);
    expect(newVisitorSls).toEqual(oldNewSls.result);
    expect(newVisitorSls.items).toEqual([]);
    expect(newVisitorSls.meta.all_caught_up).toBe(true);
    expect(newVisitorStats.queries.some((q) => q.includes('user_follows'))).toBe(false);
    expect(newVisitorStats.queries.some((q) => q.includes('catch_up_candidates'))).toBe(false);

    // 2) Caught-up user: short-circuits too
    const oldCuSls = await runOldSinceLastSeen(DB, 'u-caught-up', NOW);
    const { db: countedCuDb, stats: cuStats } = instrumentRowsRead(DB);
    const newCuSls = await new DbClient(countedCuDb).getSinceLastSeenEvents('u-caught-up', NOW);
    expect(newCuSls).toEqual(oldCuSls.result);
    expect(cuStats.queries.some((q) => q.includes('user_follows'))).toBe(false);
    expect(cuStats.queries.some((q) => q.includes('catch_up_candidates'))).toBe(false);

    // 3) User with updates (including pagination)
    for (const opts of [{}, { limit: 2, offset: 1 }]) {
      const oldUpdSls = await runOldSinceLastSeen(DB, 'u-updates', NOW, opts);
      const newUpdSls = await client.getSinceLastSeenEvents('u-updates', NOW, opts);
      expect(newUpdSls).toEqual(oldUpdSls.result);
    }

    // 4) Personalized feed for new user, caught-up user, and user with follows/updates
    for (const [uid, opts] of [
      ['brand-new-for-you', {}],
      ['u-caught-up', {}],
      ['u-updates', {}],
      ['u-updates', { limit: 2, offset: 2 }],
    ] as const) {
      const oldFy = await runOldPersonalizedFeed(DB, uid, NOW, opts);
      const newFy = await client.getPersonalizedFeedEvents(uid, NOW, opts);
      expect(newFy).toEqual(oldFy.result);
    }
  });
});

// ─── 2. Realistic Scale Equivalence + Rows Read Benchmark ────────────────

describe('D1 row-read measurement and full-scale equivalence (local D1)', () => {
  // 800 active events (120 in last 7 days, 680 older), 3,200 articles, topics, briefs, deltas, claims.
  const TOTAL_EVENTS = 800;
  const RECENT_COUNT = 120;

  beforeAll(async () => {
    await initSchema();
    await resetSchema();

    const stmts: D1PreparedStatement[] = [];
    for (let e = 1; e <= TOTAL_EVENTS; e++) {
      const isRecent = e > TOTAL_EVENTS - RECENT_COUNT;
      const baseTs = isRecent
        ? NOW - (TOTAL_EVENTS - e) * 3600
        : NOW - SEVEN_DAYS - (TOTAL_EVENTS - RECENT_COUNT + 1 - e) * 3600;
      stmts.push(
        DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, started_at, status, created_at) VALUES (?1, ?2, ?3, 'Desc', 'medium', ?4, 'active', ?4)")
          .bind(e, `scale-h-${e}`, `OpenAI Scale Event ${e}`, baseTs)
      );
      for (let k = 0; k < 4; k++) {
        const aId = (e - 1) * 4 + k + 1;
        const pub = baseTs - k * 600;
        const srcId = 1 + ((e + k) % 4);
        stmts.push(
          DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'processed')")
            .bind(aId, `scale-ext-${aId}`, srcId, `Story ${aId}`, `https://t.test/s/${aId}`, pub)
        );
        stmts.push(DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(aId, e));
        stmts.push(
          DB.prepare('INSERT OR IGNORE INTO article_topics (article_raw_id, topic_id) VALUES (?1, ?2), (?1, ?3)')
            .bind(aId, 4 - (k % 3), 1 + ((e + k) % 4))
        );
      }
      if (e % 2 === 0) {
        stmts.push(
          DB.prepare("INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, version, status, created_at, updated_at) VALUES (?1, '{}', 'fp', '[]', 2, 4, 2, 'completed', ?2, ?2)")
            .bind(e, baseTs + 60)
        );
      }
      if (e % 4 === 0) {
        stmts.push(
          DB.prepare("INSERT INTO event_narrative_deltas (event_id, previous_version, current_version, content, article_fingerprint, status, created_at, updated_at) VALUES (?1, 1, 2, '{}', 'fp', 'completed', ?2, ?2)")
            .bind(e, baseTs + 120)
        );
      }
      if (e % 5 === 0) {
        stmts.push(
          DB.prepare("INSERT INTO event_claim_comparisons (event_id, version, content, article_fingerprint, status, created_at, updated_at) VALUES (?1, 1, '[]', 'fp', 'completed', ?2, ?2)")
            .bind(e, baseTs + 180)
        );
      }
    }
    stmts.push(
      DB.prepare("INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES ('scale-caught-up', ?1, ?1, ?2)").bind(NOW, NOW + 1000),
      DB.prepare("INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES ('scale-updates', ?1, ?1, ?2)").bind(NOW - 86400, NOW - 10 * 3600),
      DB.prepare("INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES ('scale-many-updates', ?1, ?1, ?2)").bind(NOW - 30 * 86400, NOW - 100 * 3600),
      DB.prepare("INSERT INTO user_follows (user_id, target_type, target_id, created_at) VALUES ('scale-updates', 'topic', 'artificial-intelligence', ?1)").bind(NOW - 86400)
    );
    for (let i = 0; i < stmts.length; i += 100) {
      await DB.batch(stmts.slice(i, i + 100));
    }
  });

  it('matches old output identically and cuts D1 rows_read across all three queries', async () => {
    // 1. getPersonalizedFeedEvents (apples-to-apples total rows_read across entire method)
    const { db: oldFyDb, stats: oldFyStats } = instrumentRowsRead(DB);
    const oldFy = await runOldPersonalizedFeed(oldFyDb, 'scale-updates', NOW);
    const { db: fyDb, stats: fyStats } = instrumentRowsRead(DB);
    const newFy = await new DbClient(fyDb).getPersonalizedFeedEvents('scale-updates', NOW);
    expect(newFy).toEqual(oldFy.result);
    expect(fyStats.rowsRead).toBeLessThan(oldFyStats.rowsRead);

    // 2a. getSinceLastSeenEvents — brand-new visitor (short-circuits before follows/reads)
    const { db: oldSlsNewDb, stats: oldSlsNewStats } = instrumentRowsRead(DB);
    const oldSlsNew = await runOldSinceLastSeen(oldSlsNewDb, 'scale-brand-new-visitor', NOW);
    const { db: slsNewDb, stats: slsNewStats } = instrumentRowsRead(DB);
    const newSlsNew = await new DbClient(slsNewDb).getSinceLastSeenEvents('scale-brand-new-visitor', NOW);
    expect(newSlsNew.items).toEqual(oldSlsNew.result.items);
    expect(newSlsNew.meta.total_changed_events).toBe(0);
    expect(newSlsNew.meta.all_caught_up).toBe(true);
    expect(slsNewStats.queries.some((q) => q.includes('user_follows'))).toBe(false);
    expect(slsNewStats.rowsRead).toBeLessThan(oldSlsNewStats.rowsRead);

    // 2b. getSinceLastSeenEvents — caught-up visitor
    const { db: oldSlsCuDb, stats: oldSlsCuStats } = instrumentRowsRead(DB);
    const oldSlsCu = await runOldSinceLastSeen(oldSlsCuDb, 'scale-caught-up', NOW);
    const { db: slsCuDb, stats: slsCuStats } = instrumentRowsRead(DB);
    const newSlsCu = await new DbClient(slsCuDb).getSinceLastSeenEvents('scale-caught-up', NOW);
    expect(newSlsCu).toEqual(oldSlsCu.result);
    expect(slsCuStats.queries.some((q) => q.includes('user_follows'))).toBe(false);
    expect(slsCuStats.rowsRead).toBeLessThan(oldSlsCuStats.rowsRead);

    // 2c. getSinceLastSeenEvents — user with updates (10 changed events)
    const { db: oldSlsUpdDb, stats: oldSlsUpdStats } = instrumentRowsRead(DB);
    const oldSlsUpd = await runOldSinceLastSeen(oldSlsUpdDb, 'scale-updates', NOW);
    const { db: slsUpdDb, stats: slsUpdStats } = instrumentRowsRead(DB);
    const newSlsUpd = await new DbClient(slsUpdDb).getSinceLastSeenEvents('scale-updates', NOW);
    expect(newSlsUpd).toEqual(oldSlsUpd.result);
    expect(slsUpdStats.rowsRead).toBeLessThan(oldSlsUpdStats.rowsRead);

    // 2d. getSinceLastSeenEvents — >50 changed events (100 changed events -> capped at 50 identically)
    const oldSlsMany = await runOldSinceLastSeen(DB, 'scale-many-updates', NOW);
    const newSlsMany = await new DbClient(DB).getSinceLastSeenEvents('scale-many-updates', NOW);
    expect(newSlsMany).toEqual(oldSlsMany.result);
    expect(newSlsMany.items).toHaveLength(20);
    expect(newSlsMany.meta.total_changed_events).toBe(50);

    // 3. getRecentActiveEvents(5)
    const oldRecentRes = await DB.prepare(OLD_RECENT_ACTIVE_SQL).bind(5).all();
    const oldRecentReads = Number((oldRecentRes.meta as { rows_read?: number } | undefined)?.rows_read ?? 0);
    const { db: recentDb, stats: recentStats } = instrumentRowsRead(DB);
    const newRecent = await new DbClient(recentDb).getRecentActiveEvents(5, NOW);
    expect(newRecent).toEqual(oldRecentRes.results);
    expect(recentStats.rowsRead).toBeLessThan(oldRecentReads);

    // Verify index use in EXPLAIN QUERY PLAN for the new queries
    const { db: planSpyDb, stats: planStats } = instrumentRowsRead(DB);
    await new DbClient(planSpyDb).getPersonalizedFeedEvents('scale-updates', NOW);
    const windowIdSql = planStats.queries.find((q) => q.includes('a.published_at >= ?1') && q.includes('LIMIT 50'));
    expect(windowIdSql).toBeDefined();
    const fyPlan = (await DB.prepare(`EXPLAIN QUERY PLAN ${windowIdSql!}`).bind(NOW - SEVEN_DAYS).all<{ detail: string }>()).results.map((r) => r.detail);
    expect(fyPlan.some((d) => /SEARCH a USING .*idx_articles_raw_published_at/.test(d))).toBe(true);

    console.info('[D1_ROWS_READ_BENCHMARK]', JSON.stringify({
      fixture: { events: TOTAL_EVENTS, recent_7d: RECENT_COUNT, articles: TOTAL_EVENTS * 4 },
      getPersonalizedFeedEvents: { before: oldFyStats.rowsRead, after: fyStats.rowsRead },
      getSinceLastSeenEvents_new_user: { before: oldSlsNewStats.rowsRead, after: slsNewStats.rowsRead },
      getSinceLastSeenEvents_caught_up: { before: oldSlsCuStats.rowsRead, after: slsCuStats.rowsRead },
      getSinceLastSeenEvents_with_updates: { before: oldSlsUpdStats.rowsRead, after: slsUpdStats.rowsRead },
      getRecentActiveEvents_5: { before: oldRecentReads, after: recentStats.rowsRead },
    }));
  });
});
