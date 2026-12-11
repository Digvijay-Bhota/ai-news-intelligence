/// <reference types="vite/client" />
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { COMPLETED_BRIEF_FALLBACK_LIMIT, createDbClient } from '../src/db/client';
import { route } from '../src/router';
import { computeArticleFingerprint, generateAndSaveEventBrief, parseStoredEventBrief } from '../src/tasks/brief-generator';
import { generateAndSaveNarrativeDelta } from '../src/tasks/narrative-delta-generator';
import { generateAndSaveClaimComparisons } from '../src/tasks/claim-comparison-generator';
import { GeminiDeferredError, resetModelRouterMemory } from '../src/tasks/model-router';
import { runPipeline } from '../src/tasks/orchestrator';
import { buildSignedRequest, sha256Hex } from '../src/utils/hmac';
import { createMockEnv, TEST_SECRET } from './setup';
import type { ArticleRaw, Env, EventBrief, EventBriefRow } from '../src/types';

function splitSchema(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

async function signedRequest(path: string, method = 'GET'): Promise<Request> {
  const ts = Math.floor(Date.now() / 1000);
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
  });
  return buildSignedRequest(req, TEST_SECRET, `lkg-nonce-${ts}-${Math.random()}`, ts);
}

/** Parses a stored brief against the article IDs saved on its own row. */
function parseStoredRow(row: EventBriefRow): EventBrief | null {
  return parseStoredEventBrief(row.content, new Set(JSON.parse(row.article_ids) as number[]));
}

function makeBriefJson(summary: string, articleIds: number[]): string {
  const brief: EventBrief = {
    summary,
    why_it_matters: 'Important industry shift backed by multiple independent newsrooms.',
    key_developments: ['Confirmed release schedule', 'Technical benchmarks published'],
    key_entities: [{ name: 'Acme AI', type: 'organization', relevance: 'Primary developer' }],
    uncertainties: ['Pricing tiers remain unannounced'],
    source_references: articleIds.map((id) => ({
      article_id: id,
      claim_context: `Reported in article ${id}`,
    })),
  };
  return JSON.stringify(brief);
}

function geminiSuccessResponse(payload: unknown): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function geminiQuota429Response(): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded for quota metric generativelanguage.googleapis.com/generate_requests_per_model',
      },
    }),
    {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '120' },
    }
  );
}

let seq = 0;
function nextSeq(): number {
  seq += 1;
  return seq;
}

async function seedEvent(
  d1: D1Database,
  options: {
    articleCount?: number;
    publishedAt?: number;
    title?: string;
  } = {}
): Promise<{
  eventId: number;
  hash: string;
  articleIds: number[];
  articles: (ArticleRaw & { source?: string })[];
  sourceIds: number[];
}> {
  const uid = nextSeq();
  const now = Math.floor(Date.now() / 1000);
  const pubAt = options.publishedAt ?? now - 1800;
  const articleCount = options.articleCount ?? 3;
  const hash = `lkg-event-${uid}`;

  const sourceIds: number[] = [];
  for (let s = 0; s < Math.min(2, articleCount); s++) {
    const srcRes = await d1
      .prepare('INSERT INTO sources (name, feed_url, base_url, source_type, active) VALUES (?1, ?2, ?3, ?4, 0) RETURNING id')
      .bind(`Source ${uid}-${s}`, `https://feed-${uid}-${s}.example.com/rss`, `https://news-${uid}-${s}.example.com`, 'rss')
      .first<{ id: number }>();
    sourceIds.push(srcRes!.id);
  }

  const eventRes = await d1
    .prepare(
      `INSERT INTO events (event_hash, title, description, severity, started_at, status)
       VALUES (?1, ?2, ?3, 'high', ?4, 'active') RETURNING id`
    )
    .bind(hash, options.title ?? `Event ${uid}`, 'Verified test event description', pubAt)
    .first<{ id: number }>();
  const eventId = eventRes!.id;

  const articleIds: number[] = [];
  const articles: (ArticleRaw & { source?: string })[] = [];

  for (let i = 0; i < articleCount; i++) {
    const sourceId = sourceIds[i % sourceIds.length];
    const artRes = await d1
      .prepare(
        `INSERT INTO articles_raw (external_id, source_id, title, url, summary, raw_content, published_at, fetched_at, language, status)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, 'en', 'processed') RETURNING *`
      )
      .bind(
        `ext-${uid}-${i}`,
        sourceId,
        `Report ${i + 1} for event ${uid}`,
        `https://news-${uid}.example.com/article-${i}`,
        `Summary of report ${i + 1}`,
        `Body content of report ${i + 1}`,
        pubAt - (articleCount - 1 - i) * 60
      )
      .first<ArticleRaw>();
    articleIds.push(artRes!.id);
    articles.push({ ...artRes!, source: `Source ${uid}-${i % sourceIds.length}` });

    await d1
      .prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)')
      .bind(artRes!.id, eventId)
      .run();
  }

  return { eventId, hash, articleIds, articles, sourceIds };
}

async function addArticleToEvent(
  d1: D1Database,
  eventId: number,
  sourceId: number,
  publishedAt: number,
  label: string
): Promise<number> {
  const uid = nextSeq();
  const artRes = await d1
    .prepare(
      `INSERT INTO articles_raw (external_id, source_id, title, url, summary, raw_content, published_at, fetched_at, language, status)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, 'en', 'processed') RETURNING id`
    )
    .bind(
      `ext-add-${uid}`,
      sourceId,
      `Follow-up report ${label}`,
      `https://news-${uid}.example.com/${label}`,
      `Follow-up summary ${label}`,
      `Follow-up body ${label}`,
      publishedAt
    )
    .first<{ id: number }>();

  await d1.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(artRes!.id, eventId).run();
  return artRes!.id;
}

describe('Daily Briefing Last-Known-Good Reliability (D1 Integration)', () => {
  const bindings = workerEnv as unknown as { DB: D1Database; CACHE: KVNamespace };
  let env: Env;

  beforeAll(async () => {
    for (const stmt of splitSchema(schemaSql)) {
      await bindings.DB.prepare(stmt).run();
    }
  });

  beforeEach(async () => {
    resetModelRouterMemory();
    env = createMockEnv({ DB: bindings.DB, CACHE: bindings.CACHE, GEMINI_API_KEY: 'test-gemini-key' });
    await bindings.DB.prepare('DELETE FROM event_claim_comparisons').run();
    await bindings.DB.prepare('DELETE FROM event_narrative_deltas').run();
    await bindings.DB.prepare('DELETE FROM event_briefs').run();
    await bindings.DB.prepare('DELETE FROM ai_logs').run();
    await bindings.DB.prepare('DELETE FROM ai_jobs').run();
    await bindings.DB.prepare('DELETE FROM article_events').run();
    await bindings.DB.prepare('DELETE FROM events').run();
    await bindings.DB.prepare('DELETE FROM articles_raw').run();
    await bindings.DB.prepare('DELETE FROM sources').run();
    await bindings.DB.prepare('DELETE FROM pipeline_jobs').run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetModelRouterMemory();
  });

  it('Case 1: Completed v1 -> Failed v2 returns v1 brief cleanly while exposing v2 failed latest_attempt without leaking secrets', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { eventId, hash, articleIds, sourceIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 1200 });
    const db = createDbClient(env);

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES (?1, ?2, 'fp-v1', ?3, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', NULL, ?4, ?4)`
      )
      .bind(eventId, makeBriefJson('Version 1 completed summary', articleIds), JSON.stringify(articleIds), now - 900)
      .run();

    await bindings.DB
      .prepare(
        `INSERT INTO event_claim_comparisons (event_id, version, content, article_fingerprint, model, status, error_message, created_at, updated_at)
         VALUES (?1, 1, ?2, 'fp-v1', 'gemini-3.5-flash-lite', 'completed', NULL, ?3, ?3)`
      )
      .bind(
        eventId,
        JSON.stringify([
          {
            claim: 'Core release date confirmed',
            status: 'consensus',
            sources: [{ source_id: sourceIds[0], source_name: 'Wire A', position: 'Confirmed Q4', article_ids: [articleIds[0]] }],
          },
        ]),
        now - 900
      )
      .run();

    // Two new articles arrive before v2 fails
    await addArticleToEvent(bindings.DB, eventId, sourceIds[0], now - 300, 'new-1');
    await addArticleToEvent(bindings.DB, eventId, sourceIds[1], now - 200, 'new-2');

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES (?1, ?2, 'fp-v2', ?3, 2, 4, 'gemini-3.5-flash-lite', 2, 'failed', 'Grounding violation: secret prompt leaked article_id 999', ?4, ?4)`
      )
      .bind(
        eventId,
        JSON.stringify({ error: 'FAILED V2 RAW PAYLOAD SHOULD NEVER BE RETURNED' }),
        JSON.stringify(articleIds),
        now - 60
      )
      .run();

    const res = await route(await signedRequest(`/api/v1/events/${hash}`), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: {
        brief: EventBrief | null;
        brief_metadata: { version: number; status: string; is_stale: boolean; unincorporated_article_count: number } | null;
        latest_attempt: {
          version: number;
          status: string;
          attempted_at: number;
          error_class: string | null;
          error_message?: unknown;
          model?: unknown;
        } | null;
        claim_comparisons: unknown[];
        change_summary: { has_changed: boolean; article_delta: number } | null;
      };
    };

    expect(body.success).toBe(true);
    expect(body.data.brief?.summary).toBe('Version 1 completed summary');
    expect(body.data.brief_metadata?.version).toBe(1);
    expect(body.data.brief_metadata?.status).toBe('completed');
    expect(body.data.brief_metadata?.is_stale).toBe(true);
    expect(body.data.brief_metadata?.unincorporated_article_count).toBe(2);
    expect(body.data.claim_comparisons).toHaveLength(1);
    expect(body.data.change_summary?.has_changed).toBe(true);
    expect(body.data.change_summary?.article_delta).toBe(2);

    expect(body.data.latest_attempt).toEqual({
      version: 2,
      status: 'failed',
      attempted_at: now - 60,
      article_fingerprint: 'fp-v2',
      article_count: 4,
      source_count: 2,
      error_class: 'validation_error',
    });
    expect(body.data.latest_attempt).not.toHaveProperty('error_message');
    expect(body.data.latest_attempt).not.toHaveProperty('model');
    expect(JSON.stringify(body.data)).not.toContain('FAILED V2 RAW PAYLOAD');
    expect(JSON.stringify(body.data)).not.toContain('secret prompt leaked');

    // Sanity check direct DbClient method as well
    const state = await db.getEventBriefState(eventId, parseStoredRow);
    expect(state.latestCompleted?.version).toBe(1);
    expect(state.latestAttempt?.version).toBe(2);
  });

  it('Case 2: Completed v1 -> Deferred v2 keeps v1 brief visible and exposes deferred latest_attempt', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { eventId, hash, articleIds, sourceIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 1000 });

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES (?1, ?2, 'fp-v1', ?3, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', NULL, ?4, ?4)`
      )
      .bind(eventId, makeBriefJson('Version 1 completed before deferral', articleIds), JSON.stringify(articleIds), now - 800)
      .run();

    await addArticleToEvent(bindings.DB, eventId, sourceIds[0], now - 200, 'defer-1');

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES (?1, '{}', 'fp-v2', ?2, 2, 3, 'gemini-3.5-flash-lite', 2, 'deferred', 'Gemini event_brief deferred (models_unavailable)', ?3, ?3)`
      )
      .bind(eventId, JSON.stringify(articleIds), now - 30)
      .run();

    const res = await route(await signedRequest(`/api/v1/events/${hash}`), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        brief: EventBrief | null;
        brief_metadata: { version: number; status: string; unincorporated_article_count: number } | null;
        latest_attempt: { version: number; status: string; error_class: string | null } | null;
      };
    };

    expect(body.data.brief?.summary).toBe('Version 1 completed before deferral');
    expect(body.data.brief_metadata?.version).toBe(1);
    expect(body.data.brief_metadata?.status).toBe('completed');
    expect(body.data.brief_metadata?.unincorporated_article_count).toBe(1);
    expect(body.data.latest_attempt?.version).toBe(2);
    expect(body.data.latest_attempt?.status).toBe('deferred');
    expect(body.data.latest_attempt?.error_class).toBe('model_unavailable');
  });

  it('Case 3: Completed v1 -> Generating v2 keeps v1 brief visible and exposes generating latest_attempt', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { eventId, hash, articleIds, sourceIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 1000 });

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES (?1, ?2, 'fp-v1', ?3, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', NULL, ?4, ?4)`
      )
      .bind(eventId, makeBriefJson('Version 1 completed while v2 runs', articleIds), JSON.stringify(articleIds), now - 800)
      .run();

    await addArticleToEvent(bindings.DB, eventId, sourceIds[0], now - 100, 'gen-1');

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES (?1, '{}', 'fp-v2', ?2, 2, 3, 'gemini-3.5-flash-lite', 2, 'generating', NULL, ?3, ?3)`
      )
      .bind(eventId, JSON.stringify(articleIds), now - 15)
      .run();

    const res = await route(await signedRequest(`/api/v1/events/${hash}`), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        brief: EventBrief | null;
        brief_metadata: { version: number; status: string } | null;
        latest_attempt: { version: number; status: string; error_class: string | null } | null;
      };
    };

    expect(body.data.brief?.summary).toBe('Version 1 completed while v2 runs');
    expect(body.data.brief_metadata?.version).toBe(1);
    expect(body.data.brief_metadata?.status).toBe('completed');
    expect(body.data.latest_attempt?.version).toBe(2);
    expect(body.data.latest_attempt?.status).toBe('generating');
    expect(body.data.latest_attempt?.error_class).toBeNull();
  });

  it('Case 4: Never completed returns brief: null across failed, deferred, and generating attempts', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<{
      status: 'failed' | 'deferred' | 'generating';
      errorMsg: string | null;
      expectedClass: string | null;
    }> = [
      { status: 'failed', errorMsg: 'Gemini API 503 upstream outage', expectedClass: 'upstream_error' },
      { status: 'deferred', errorMsg: 'Gemini event_brief deferred (models_unavailable)', expectedClass: 'model_unavailable' },
      { status: 'generating', errorMsg: null, expectedClass: null },
    ];

    for (const c of cases) {
      const { eventId, hash, articleIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 500 });
      await bindings.DB
        .prepare(
          `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 2, 2, 'gemini-3.5-flash-lite', 1, ?5, ?6, ?7, ?7)`
        )
        .bind(
          eventId,
          c.status === 'generating' ? '{}' : JSON.stringify({ error: 'Internal failed text' }),
          `fp-${c.status}-${eventId}`,
          JSON.stringify(articleIds),
          c.status,
          c.errorMsg,
          now - 60
        )
        .run();

      const res = await route(await signedRequest(`/api/v1/events/${hash}`), env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: {
          brief: EventBrief | null;
          brief_metadata: { version: number; status: string } | null;
          latest_attempt: { version: number; status: string; error_class: string | null } | null;
        };
      };

      expect(body.data.brief).toBeNull();
      expect(body.data.brief_metadata?.status).toBe(c.status);
      expect(body.data.latest_attempt?.version).toBe(1);
      expect(body.data.latest_attempt?.status).toBe(c.status);
      expect(body.data.latest_attempt?.error_class).toBe(c.expectedClass);
    }
  });

  it('Case 5: Preserves 48-hour event freshness boundary on API while serving last completed brief for eligible events', async () => {
    const now = Math.floor(Date.now() / 1000);
    const eligible = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 172740 }); // 47h 59m
    const stale = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 172860 }); // 48h 01m

    for (const item of [eligible, stale]) {
      await bindings.DB
        .prepare(
          `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', ?5, ?5)`
        )
        .bind(item.eventId, makeBriefJson(`Completed for ${item.hash}`, item.articleIds), `fp-1-${item.eventId}`, JSON.stringify(item.articleIds), now - 3600)
        .run();
    }

    const eligibleRes = await route(await signedRequest(`/api/v1/events/${eligible.hash}`), env);
    const eligibleJson = (await eligibleRes.json()) as { data: { event: { freshness: string }; brief: EventBrief | null } };
    expect(eligibleJson.data.event.freshness).toBe('active');
    expect(eligibleJson.data.brief?.summary).toContain(eligible.hash);

    const staleRes = await route(await signedRequest(`/api/v1/events/${stale.hash}`), env);
    const staleJson = (await staleRes.json()) as { data: { event: { freshness: string }; brief: EventBrief | null } };
    expect(staleJson.data.event.freshness).toBe('stale');
    expect(staleJson.data.brief?.summary).toContain(stale.hash);
  });

  it('Case 6a: Deterministic ordering with multiple versions and equal timestamps, plus 1-query getEventBriefState (no N+1)', async () => {
    const fixedTs = 1_765_000_000;
    const { eventId, hash, articleIds } = await seedEvent(bindings.DB, { articleCount: 2 });

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES
           (?1, ?2, 'fp-1', ?6, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', NULL, ?7, ?7),
           (?1, ?3, 'fp-2', ?6, 2, 2, 'gemini-3.5-flash-lite', 2, 'completed', NULL, ?7, ?7),
           (?1, ?4, 'fp-3', ?6, 2, 2, 'gemini-3.5-flash-lite', 3, 'failed', 'Rate limit 429', ?7, ?7),
           (?1, ?5, 'fp-4', ?6, 2, 2, 'gemini-3.5-flash-lite', 4, 'deferred', 'Quota exhausted', ?7, ?7)`
      )
      .bind(
        eventId,
        makeBriefJson('Completed v1 older summary', articleIds),
        makeBriefJson('Completed v2 latest summary', articleIds),
        JSON.stringify({ error: 'v3 failed' }),
        JSON.stringify({ error: 'v4 deferred' }),
        JSON.stringify(articleIds),
        fixedTs
      )
      .run();

    const db = createDbClient(env);
    const prepareSpy = vi.spyOn(bindings.DB, 'prepare');
    const state = await db.getEventBriefState(eventId, parseStoredRow);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    prepareSpy.mockRestore();

    expect(state.latestCompleted?.version).toBe(2);
    expect(state.latestAttempt?.version).toBe(4);
    expect(state.latestAttempt?.status).toBe('deferred');

    const res = await route(await signedRequest(`/api/v1/events/${hash}`), env);
    const body = (await res.json()) as {
      data: {
        brief: EventBrief | null;
        brief_metadata: { version: number; status: string } | null;
        latest_attempt: { version: number; status: string; error_class: string | null } | null;
      };
    };

    expect(body.data.brief?.summary).toBe('Completed v2 latest summary');
    expect(body.data.brief_metadata?.version).toBe(2);
    expect(body.data.latest_attempt?.version).toBe(4);
    expect(body.data.latest_attempt?.status).toBe('deferred');
    expect(body.data.latest_attempt?.error_class).toBe('quota_exhausted');
  });

  it('Case 6b: Synthesis generators record GeminiDeferredError as deferred + warning, preserve v1, and reclaim leases on retry', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { eventId, hash, articleIds, articles, sourceIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 900 });
    const eventMeta = { id: eventId, hash, title: 'Brief Deferral Event', description: 'Desc', severity: 'high' };

    const v1Row = await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, created_at, updated_at)
         VALUES (?1, ?2, 'fp-initial-v1', ?3, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', ?4, ?4) RETURNING *`
      )
      .bind(eventId, makeBriefJson('Existing v1 completed summary', articleIds), JSON.stringify(articleIds), now - 600)
      .first<EventBriefRow>();

    // Add a new article so generateAndSaveEventBrief targets v2
    const addedId = await addArticleToEvent(bindings.DB, eventId, sourceIds[0], now - 100, 'v2-new');
    const allArticles: (ArticleRaw & { source?: string })[] = [
      ...articles,
      {
        id: addedId,
        external_id: 'ext-v2-new',
        source_id: sourceIds[0],
        title: 'Follow-up report v2-new',
        url: 'https://news.example.com/v2-new',
        summary: 'Follow-up summary v2-new',
        raw_content: 'Follow-up body v2-new',
        published_at: now - 100,
        fetched_at: now - 100,
        language: 'en',
        status: 'processed',
        created_at: now - 100,
        source: 'Source 0',
      },
    ];
    const allIds = [...articleIds, addedId];

    // 1. All Gemini models return 429 RESOURCE_EXHAUSTED -> GeminiDeferredError
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => geminiQuota429Response()));

    await expect(generateAndSaveEventBrief(env, eventMeta, allArticles)).rejects.toBeInstanceOf(GeminiDeferredError);

    const db = createDbClient(env);
    const afterDefer = await db.getEventBriefState(eventId, parseStoredRow);
    expect(afterDefer.latestCompleted?.version).toBe(1);
    expect(afterDefer.latestAttempt?.version).toBe(2);
    expect(afterDefer.latestAttempt?.status).toBe('deferred');

    const briefJob = await bindings.DB
      .prepare("SELECT status FROM ai_jobs WHERE job_type = 'event_brief' ORDER BY id DESC LIMIT 1")
      .first<{ status: string }>();
    const briefLog = await bindings.DB
      .prepare("SELECT log_level FROM ai_logs ORDER BY id DESC LIMIT 1")
      .first<{ log_level: string }>();
    expect(briefJob?.status).toBe('deferred');
    expect(briefLog?.log_level).toBe('warning');

    // Also verify delta & claim comparison generators handle GeminiDeferredError non-fatally as 'deferred'
    const fakeV2BriefRow: EventBriefRow = {
      ...v1Row!,
      id: afterDefer.latestAttempt!.id,
      version: 2,
      article_fingerprint: await computeArticleFingerprint(eventId, allArticles),
      content: makeBriefJson('Completed v2 brief summary', allIds),
      status: 'completed',
    };

    const deltaDefer = await generateAndSaveNarrativeDelta(env, eventMeta, v1Row!, fakeV2BriefRow, allArticles);
    expect(deltaDefer).toBeNull();
    const deltaRow = await db.getNarrativeDelta(eventId, 2);
    expect(deltaRow?.status).toBe('deferred');

    const compDefer = await generateAndSaveClaimComparisons(env, eventMeta, fakeV2BriefRow, allArticles);
    expect(compDefer).toBeNull();
    const compRow = await db.getClaimComparisons(eventId, 2);
    expect(compRow?.status).toBe('deferred');

    // Clear cooldown for claim comparison recovery and verify deferred lease reclaim succeeds
    await bindings.CACHE.delete('gemini:cooldown:gemini-3.5-flash-lite');
    await bindings.CACHE.delete('gemini:cooldown:gemini-3.1-flash-lite');
    resetModelRouterMemory();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        geminiSuccessResponse([
          {
            claim: 'Acme AI shipped open weights',
            status: 'consensus',
            sources: [{ source_id: sourceIds[0], source_name: 'Source 0', position: 'Confirmed release', article_ids: [articleIds[0]] }],
          },
        ])
      )
    );
    const compRecovered = await generateAndSaveClaimComparisons(env, eventMeta, fakeV2BriefRow, allArticles);
    expect(compRecovered?.status).toBe('completed');

    // 2. Pipeline retries the deferred v2 brief AND builds v1 -> v2 delta without 1h 'failed' cooldown
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        geminiSuccessResponse({
          summary: 'Recovered v2 summary',
          why_it_matters: 'Confirms progression after deferral.',
          key_developments: ['New report integrated'],
          key_entities: [{ name: 'Acme AI', type: 'organization', relevance: 'Developer' }],
          uncertainties: [],
          source_references: allIds.map((id) => ({ article_id: id, claim_context: `Ref ${id}` })),
          previous_version: 1,
          current_version: 2,
          newly_confirmed: [],
          changed_claims: [],
          removed_or_no_longer_supported: [],
          unchanged_core: ['Core launch confirmed'],
          open_questions: [],
        })
      )
    );

    await runPipeline(env);

    const recoveredState = await db.getEventBriefState(eventId, parseStoredRow);
    expect(recoveredState.latestAttempt?.version).toBe(2);
    expect(recoveredState.latestAttempt?.status).toBe('completed');
    expect(recoveredState.latestCompleted?.version).toBe(2);
    expect(JSON.parse(recoveredState.latestCompleted!.content).summary).toBe('Recovered v2 summary');

    // Narrative delta should have reclaimed its deferred row cleanly between v1 and v2
    const deltaAfterRecovery = await db.getNarrativeDelta(eventId, 2);
    expect(deltaAfterRecovery?.status).toBe('completed');
    expect(deltaAfterRecovery?.previous_version).toBe(1);
    expect(deltaAfterRecovery?.current_version).toBe(2);
  });

  it('Case 6c: Breaks equal-version/equal-timestamp ties deterministically by id DESC and degrades safely on corrupt completed JSON', async () => {
    const fixedTs = 1_765_000_123;
    const { eventId, hash, articleIds } = await seedEvent(bindings.DB, { articleCount: 2 });

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES
           (?1, ?2, 'fp-tie-a', ?4, 2, 2, 'gemini-3.5-flash-lite', 2, 'completed', NULL, ?5, ?5),
           (?1, ?3, 'fp-tie-b', ?4, 2, 2, 'gemini-3.5-flash-lite', 2, 'completed', NULL, ?5, ?5)`
      )
      .bind(
        eventId,
        makeBriefJson('Earlier row at v2 summary', articleIds),
        makeBriefJson('Later id at v2 wins tie', articleIds),
        JSON.stringify(articleIds),
        fixedTs
      )
      .run();

    const tieRes = await route(await signedRequest(`/api/v1/events/${hash}`), env);
    const tieJson = (await tieRes.json()) as { data: { brief: EventBrief | null } };
    expect(tieJson.data.brief?.summary).toBe('Later id at v2 wins tie');

    // Corrupt JSON on a completed row must never crash the endpoint or fabricate a brief
    const corruptEvent = await seedEvent(bindings.DB, { articleCount: 2 });
    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, created_at, updated_at)
         VALUES (?1, '{not-valid-json', 'fp-corrupt', ?2, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', ?3, ?3)`
      )
      .bind(corruptEvent.eventId, JSON.stringify(corruptEvent.articleIds), fixedTs)
      .run();

    const corruptRes = await route(await signedRequest(`/api/v1/events/${corruptEvent.hash}`), env);
    expect(corruptRes.status).toBe(200);
    const corruptJson = (await corruptRes.json()) as {
      data: { brief: EventBrief | null; brief_metadata: unknown; latest_attempt: { status: string } | null };
    };
    expect(corruptJson.data.brief).toBeNull();
    expect(corruptJson.data.brief_metadata).toBeNull();
    expect(corruptJson.data.latest_attempt?.status).toBe('completed');
  });

  it('Case 6d: Skips failed retries within 1h cooldown, then builds v1 -> v3 narrative delta when new articles trigger v3', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { eventId, hash, articleIds, articles, sourceIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 600 });

    const fp1 = await computeArticleFingerprint(eventId, articles);
    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', ?5, ?5)`
      )
      .bind(eventId, makeBriefJson('Completed v1 baseline summary', articleIds), fp1, JSON.stringify(articleIds), now - 500)
      .run();

    const art3Id = await addArticleToEvent(bindings.DB, eventId, sourceIds[0], now - 300, 'fail-v2');
    const detailAfter3 = await createDbClient(env).getEventDetailByHash(hash);
    const fp2 = await computeArticleFingerprint(eventId, detailAfter3!.articles);

    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES (?1, '{"error":"validation"}', ?2, ?3, 2, 3, 'gemini-3.5-flash-lite', 2, 'failed', 'Schema error', ?4, ?4)`
      )
      .bind(eventId, fp2, JSON.stringify([...articleIds, art3Id]), now - 120)
      .run();

    // While fingerprint still matches failed v2 inside 1h cooldown, orchestrator does not retry
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await runPipeline(env);
    expect(fetchSpy).not.toHaveBeenCalled();

    // New article arrives -> fp3 triggers v3 and generates narrative delta v1 -> v3 despite failed v2
    const art4Id = await addArticleToEvent(bindings.DB, eventId, sourceIds[1], now - 60, 'succeed-v3');
    const all4Ids = [...articleIds, art3Id, art4Id];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        geminiSuccessResponse({
          summary: 'Completed v3 after failed v2',
          why_it_matters: 'Story resumed cleanly on v3.',
          key_developments: ['Fourth article added'],
          key_entities: [],
          uncertainties: [],
          source_references: all4Ids.map((id) => ({ article_id: id, claim_context: `Cited ${id}` })),
          previous_version: 1,
          current_version: 3,
          newly_confirmed: [{ statement: 'New fourth source corroboration', source_references: [art4Id] }],
          changed_claims: [],
          removed_or_no_longer_supported: [],
          unchanged_core: [],
          open_questions: [],
        })
      )
    );

    await runPipeline(env);

    const db = createDbClient(env);
    const state = await db.getEventBriefState(eventId, parseStoredRow);
    expect(state.latestCompleted?.version).toBe(3);
    expect(state.latestAttempt?.version).toBe(3);

    const deltaV1ToV3 = await db.getNarrativeDelta(eventId, 3);
    expect(deltaV1ToV3?.status).toBe('completed');
    expect(deltaV1ToV3?.previous_version).toBe(1);
    expect(deltaV1ToV3?.current_version).toBe(3);
  });

  it('Case 6e: Falls back from corrupt completed v2/v3 to valid v1 while preserving latest_attempt, or returns brief: null if none valid', async () => {
    const now = Math.floor(Date.now() / 1000);

    // Subcase 1: valid v1 + invalid-JSON completed v2 -> returns v1 and preserves v2 latest_attempt
    const jsonCorruptEvent = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 900 });
    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, created_at, updated_at)
         VALUES (?1, ?2, 'fp-v1-valid', ?3, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', ?4, ?4)`
      )
      .bind(
        jsonCorruptEvent.eventId,
        makeBriefJson('Valid version 1 summary preserved on corrupt v2', jsonCorruptEvent.articleIds),
        JSON.stringify(jsonCorruptEvent.articleIds),
        now - 600
      )
      .run();

    await addArticleToEvent(bindings.DB, jsonCorruptEvent.eventId, jsonCorruptEvent.sourceIds[0], now - 200, 'corrupt-v2-art');
    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, created_at, updated_at)
         VALUES (?1, '{truncated-corrupt-json', 'fp-v2-corrupt-json', ?2, 2, 3, 'gemini-3.5-flash-lite', 2, 'completed', ?3, ?3)`
      )
      .bind(jsonCorruptEvent.eventId, JSON.stringify(jsonCorruptEvent.articleIds), now - 60)
      .run();

    const db = createDbClient(env);
    const prepareSpy = vi.spyOn(bindings.DB, 'prepare');
    const state = await db.getEventBriefState(jsonCorruptEvent.eventId, parseStoredRow);
    // Newest completed (v2) fails to parse, so exactly one fallback query loads older rows.
    expect(prepareSpy).toHaveBeenCalledTimes(2);
    prepareSpy.mockRestore();
    expect(state.latestCompleted?.version).toBe(2);
    expect(state.served?.row.version).toBe(1);

    const res1 = await route(await signedRequest(`/api/v1/events/${jsonCorruptEvent.hash}`), env);
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      data: {
        brief: EventBrief | null;
        brief_metadata: { version: number; status: string; is_stale: boolean; unincorporated_article_count: number } | null;
        latest_attempt: { version: number; status: string; article_fingerprint: string | null; error_class: string | null } | null;
      };
    };
    expect(body1.data.brief?.summary).toBe('Valid version 1 summary preserved on corrupt v2');
    expect(body1.data.brief_metadata?.version).toBe(1);
    expect(body1.data.brief_metadata?.status).toBe('completed');
    expect(body1.data.brief_metadata?.is_stale).toBe(true);
    expect(body1.data.brief_metadata?.unincorporated_article_count).toBe(1);
    expect(body1.data.latest_attempt?.version).toBe(2);
    expect(body1.data.latest_attempt?.status).toBe('completed');
    expect(body1.data.latest_attempt?.article_fingerprint).toBe('fp-v2-corrupt-json');

    // Subcase 2: valid v1 + schema-invalid completed v2 + ungrounded completed v3 -> returns v1 and preserves v3 latest_attempt
    const schemaCorruptEvent = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 900 });
    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, created_at, updated_at)
         VALUES
           (?1, ?2, 'fp-v1-valid', ?5, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', ?6, ?6),
           (?1, ?3, 'fp-v2-schema-invalid', ?5, 2, 2, 'gemini-3.5-flash-lite', 2, 'completed', ?7, ?7),
           (?1, ?4, 'fp-v3-bad-grounding', ?5, 2, 2, 'gemini-3.5-flash-lite', 3, 'completed', ?8, ?8)`
      )
      .bind(
        schemaCorruptEvent.eventId,
        makeBriefJson('Valid version 1 summary preserved across schema failures', schemaCorruptEvent.articleIds),
        JSON.stringify({
          summary: 'CORRUPT V2 SCHEMA INVALID SHOULD NOT SHOW',
          why_it_matters: 'x',
          key_developments: [],
          key_entities: [],
          uncertainties: [],
          source_references: [],
        }),
        makeBriefJson('CORRUPT V3 UNGROUNDED REF SHOULD NOT SHOW', [999999]),
        JSON.stringify(schemaCorruptEvent.articleIds),
        now - 600,
        now - 300,
        now - 60
      )
      .run();

    const res2 = await route(await signedRequest(`/api/v1/events/${schemaCorruptEvent.hash}`), env);
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      data: {
        brief: EventBrief | null;
        brief_metadata: { version: number; status: string } | null;
        latest_attempt: { version: number; status: string; article_fingerprint: string | null } | null;
      };
    };
    expect(body2.data.brief?.summary).toBe('Valid version 1 summary preserved across schema failures');
    expect(body2.data.brief_metadata?.version).toBe(1);
    expect(body2.data.brief_metadata?.status).toBe('completed');
    expect(body2.data.latest_attempt?.version).toBe(3);
    expect(body2.data.latest_attempt?.status).toBe('completed');
    expect(body2.data.latest_attempt?.article_fingerprint).toBe('fp-v3-bad-grounding');
    expect(JSON.stringify(body2.data)).not.toContain('CORRUPT V2');
    expect(JSON.stringify(body2.data)).not.toContain('CORRUPT V3');

    // Subcase 3: only corrupt completed versions exist -> brief is null safely and latest_attempt is preserved
    const noneValidEvent = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 900 });
    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, created_at, updated_at)
         VALUES
           (?1, ?2, 'fp-v1-bad', ?3, 2, 2, 'gemini-3.5-flash-lite', 1, 'completed', ?4, ?4),
           (?1, '{bad-json-v2', 'fp-v2-bad', ?3, 2, 2, 'gemini-3.5-flash-lite', 2, 'completed', ?5, ?5)`
      )
      .bind(
        noneValidEvent.eventId,
        JSON.stringify({ summary: 'Invalid incomplete brief without required arrays' }),
        JSON.stringify(noneValidEvent.articleIds),
        now - 300,
        now - 60
      )
      .run();

    const res3 = await route(await signedRequest(`/api/v1/events/${noneValidEvent.hash}`), env);
    expect(res3.status).toBe(200);
    const body3 = (await res3.json()) as {
      data: {
        brief: EventBrief | null;
        brief_metadata: unknown;
        latest_attempt: { version: number; status: string; article_fingerprint: string | null } | null;
      };
    };
    expect(body3.data.brief).toBeNull();
    expect(body3.data.brief_metadata).toBeNull();
    expect(body3.data.latest_attempt?.version).toBe(2);
    expect(body3.data.latest_attempt?.status).toBe('completed');
    expect(body3.data.latest_attempt?.article_fingerprint).toBe('fp-v2-bad');
  });

  type EventResponseBody = {
    data: {
      brief: EventBrief | null;
      brief_metadata: { version: number; status: string; generated_at: number | null } | null;
      latest_attempt: { version: number; status: string; article_fingerprint: string | null; error_class: string | null } | null;
    };
  };

  async function insertBrief(
    eventId: number,
    row: {
      content: string;
      fingerprint: string;
      articleIds: number[];
      version: number;
      status: string;
      createdAt: number;
      updatedAt?: number;
      errorMessage?: string | null;
    }
  ): Promise<void> {
    await bindings.DB
      .prepare(
        `INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, source_count, article_count, model, version, status, error_message, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 2, ?5, 'gemini-3.5-flash-lite', ?6, ?7, ?8, ?9, ?10)`
      )
      .bind(
        eventId,
        row.content,
        row.fingerprint,
        JSON.stringify(row.articleIds),
        row.articleIds.length,
        row.version,
        row.status,
        row.errorMessage ?? null,
        row.createdAt,
        row.updatedAt ?? row.createdAt
      )
      .run();
  }

  it('Case 7a: Serves an older valid brief whose cited article is no longer in the event article list, grounded on its stored article IDs', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { eventId, hash, articleIds, sourceIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 1200 });

    // v1 was generated (lease at now-900, completed at now-850) citing both articles.
    await insertBrief(eventId, {
      content: makeBriefJson('Version 1 cites an article that later left the event', articleIds),
      fingerprint: 'fp-v1-grounded',
      articleIds,
      version: 1,
      status: 'completed',
      createdAt: now - 900,
      updatedAt: now - 850,
    });

    // The first cited article leaves the event's current article list; a new one arrives.
    await bindings.DB.prepare('DELETE FROM article_events WHERE article_raw_id = ?1').bind(articleIds[0]).run();
    const newArticleId = await addArticleToEvent(bindings.DB, eventId, sourceIds[1], now - 100, 'replacement');
    const detail = await createDbClient(env).getEventDetailByHash(hash);
    const currentIds = detail!.articles.map((a) => a.id);
    expect(currentIds).not.toContain(articleIds[0]);

    // The newest completed v2 is corrupt, so v1 must be served from the fallback.
    await insertBrief(eventId, {
      content: '{corrupt-v2',
      fingerprint: 'fp-v2-corrupt',
      articleIds: [articleIds[1], newArticleId],
      version: 2,
      status: 'completed',
      createdAt: now - 60,
    });

    const res = await route(await signedRequest(`/api/v1/events/${hash}`), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as EventResponseBody;
    expect(body.data.brief?.summary).toBe('Version 1 cites an article that later left the event');
    expect(body.data.brief?.source_references.map((r) => r.article_id)).toContain(articleIds[0]);
    expect(body.data.brief_metadata?.version).toBe(1);
    // generated_at is when the completed row was written (updated_at), not when its lease was created.
    expect(body.data.brief_metadata?.generated_at).toBe(now - 850);
    expect(body.data.latest_attempt?.version).toBe(2);
    expect(body.data.latest_attempt?.article_fingerprint).toBe('fp-v2-corrupt');
  });

  it(`Case 7b: Falls back past more than the old limit of 10 invalid completed rows, bounded at newest + ${COMPLETED_BRIEF_FALLBACK_LIMIT} older rows`, async () => {
    const now = Math.floor(Date.now() / 1000);

    // Seeds a valid v1 followed by `invalidCount` corrupt completed versions (the newest is the last one).
    async function seedInvalidRun(invalidCount: number) {
      const seeded = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 5000 });
      await insertBrief(seeded.eventId, {
        content: makeBriefJson(`Valid v1 behind ${invalidCount} invalid rows`, seeded.articleIds),
        fingerprint: 'fp-valid-v1',
        articleIds: seeded.articleIds,
        version: 1,
        status: 'completed',
        createdAt: now - 4000,
      });
      for (let i = 0; i < invalidCount; i++) {
        await insertBrief(seeded.eventId, {
          content: i % 2 === 0 ? `{corrupt-${i}` : makeBriefJson(`UNGROUNDED ${i} SHOULD NOT SHOW`, [999999]),
          fingerprint: `fp-invalid-${i}`,
          articleIds: seeded.articleIds,
          version: i + 2,
          status: 'completed',
          createdAt: now - 3000 + i,
        });
      }
      return seeded;
    }

    // 12 invalid rows (more than the old LIMIT 10) before the valid one: still served,
    // using the hot-path query plus one fallback query.
    const beyondOldLimit = await seedInvalidRun(12);
    const prepareSpy = vi.spyOn(bindings.DB, 'prepare');
    const state = await createDbClient(env).getEventBriefState(beyondOldLimit.eventId, parseStoredRow);
    expect(prepareSpy).toHaveBeenCalledTimes(2);
    prepareSpy.mockRestore();
    expect(state.served?.row.version).toBe(1);
    expect(state.latestCompleted?.version).toBe(13);

    const res1 = await route(await signedRequest(`/api/v1/events/${beyondOldLimit.hash}`), env);
    const body1 = (await res1.json()) as EventResponseBody;
    expect(body1.data.brief?.summary).toBe('Valid v1 behind 12 invalid rows');
    expect(body1.data.brief_metadata?.version).toBe(1);
    expect(body1.data.latest_attempt?.version).toBe(13);

    // At the bound: the newest row plus COMPLETED_BRIEF_FALLBACK_LIMIT older rows are checked,
    // so a valid row right behind newest + (LIMIT - 1) invalid rows is still served...
    const atBound = await seedInvalidRun(COMPLETED_BRIEF_FALLBACK_LIMIT);
    const res2 = await route(await signedRequest(`/api/v1/events/${atBound.hash}`), env);
    const body2 = (await res2.json()) as EventResponseBody;
    expect(body2.data.brief?.summary).toBe(`Valid v1 behind ${COMPLETED_BRIEF_FALLBACK_LIMIT} invalid rows`);

    // ...and one more invalid row puts it out of reach: brief is null, latest_attempt stays.
    const pastBound = await seedInvalidRun(COMPLETED_BRIEF_FALLBACK_LIMIT + 1);
    const res3 = await route(await signedRequest(`/api/v1/events/${pastBound.hash}`), env);
    expect(res3.status).toBe(200);
    const body3 = (await res3.json()) as EventResponseBody;
    expect(body3.data.brief).toBeNull();
    expect(body3.data.brief_metadata).toBeNull();
    expect(body3.data.latest_attempt?.version).toBe(COMPLETED_BRIEF_FALLBACK_LIMIT + 2);
    expect(JSON.stringify(body3.data)).not.toContain('SHOULD NOT SHOW');
  });

  it('Case 7c: A corrupt latest completed brief with no valid fallback returns brief: null with latest_attempt intact', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { eventId, hash, articleIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 900 });

    // The only completed row is corrupt; a later v2 attempt failed.
    await insertBrief(eventId, {
      content: '{"summary": "CORRUPT ONLY COMPLETED',
      fingerprint: 'fp-v1-corrupt',
      articleIds,
      version: 1,
      status: 'completed',
      createdAt: now - 600,
    });
    await insertBrief(eventId, {
      content: JSON.stringify({ error: 'v2 failed' }),
      fingerprint: 'fp-v2-failed',
      articleIds,
      version: 2,
      status: 'failed',
      createdAt: now - 60,
      errorMessage: 'Gemini API error (500)',
    });

    const state = await createDbClient(env).getEventBriefState(eventId, parseStoredRow);
    expect(state.served).toBeNull();
    expect(state.latestCompleted?.version).toBe(1);
    expect(state.latestAttempt?.version).toBe(2);

    const res = await route(await signedRequest(`/api/v1/events/${hash}`), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as EventResponseBody;
    expect(body.data.brief).toBeNull();
    // With no servable brief, brief_metadata describes the failed attempt, never the corrupt row.
    expect(body.data.brief_metadata?.status).toBe('failed');
    expect(body.data.brief_metadata?.version).toBe(2);
    expect(body.data.latest_attempt).toMatchObject({
      version: 2,
      status: 'failed',
      attempted_at: now - 60,
      article_fingerprint: 'fp-v2-failed',
    });
    expect(JSON.stringify(body.data)).not.toContain('CORRUPT ONLY COMPLETED');
  });

  it('Case 7d: Direct brief generation reports generated_at as the stored updated_at, not the lease created_at', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { eventId, hash, articleIds } = await seedEvent(bindings.DB, { articleCount: 2, publishedAt: now - 1200 });
    const detail = await createDbClient(env).getEventDetailByHash(hash);
    const fingerprint = await computeArticleFingerprint(eventId, detail!.articles);

    // An earlier failed attempt on the same fingerprint: the retry reuses this row, so its
    // created_at stays at now-600 while updated_at moves to the completion time.
    await insertBrief(eventId, {
      content: JSON.stringify({ error: 'earlier attempt failed' }),
      fingerprint,
      articleIds,
      version: 1,
      status: 'failed',
      createdAt: now - 600,
      errorMessage: 'Gemini API error (500)',
    });

    await bindings.DB
      .prepare(
        "INSERT OR REPLACE INTO pipeline_tokens (token_id, token_secret_hash, name, scopes, active) VALUES ('tok-lkg-brief', ?1, 'tok-lkg-brief', 'internal,admin', 1)"
      )
      .bind(await sha256Hex('lkg-brief-secret'))
      .run();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        geminiSuccessResponse(JSON.parse(makeBriefJson('Directly generated brief', articleIds)))
      )
    );

    const ts = Math.floor(Date.now() / 1000);
    const req = await buildSignedRequest(
      new Request(`http://localhost/api/v1/events/${hash}/brief`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Token-ID': 'tok-lkg-brief', 'X-Token-Secret': 'lkg-brief-secret' },
      }),
      TEST_SECRET,
      `lkg-direct-${ts}-${Math.random()}`,
      ts
    );
    const res = await route(req, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as EventResponseBody;
    expect(body.data.brief?.summary).toBe('Directly generated brief');

    const stored = await bindings.DB
      .prepare('SELECT status, created_at, updated_at FROM event_briefs WHERE event_id = ?1 AND article_fingerprint = ?2')
      .bind(eventId, fingerprint)
      .first<{ status: string; created_at: number; updated_at: number }>();
    expect(stored?.status).toBe('completed');
    expect(stored?.created_at).toBe(now - 600);
    expect(stored!.updated_at).toBeGreaterThan(stored!.created_at);
    expect(body.data.brief_metadata?.status).toBe('completed');
    expect(body.data.brief_metadata?.generated_at).toBe(stored!.updated_at);
  });
});
