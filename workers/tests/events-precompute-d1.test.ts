/// <reference types="vite/client" />
/**
 * The precomputed events views (utils/events-cache.ts, derived in memory from one
 * stats statement) must equal what DbClient.getActiveEvents returns from SQL for
 * every precomputed shape. Runs against a real local D1 (Miniflare).
 */
import { describe, it, expect, beforeAll } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-run-summary.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { DbClient, EVENT_IMAGE_CANDIDATES_PER_EVENT } from '../src/db/client';
import { PRECOMPUTED_SHAPES, loadLeadImages, pickLeadImages, precomputeEventsCache, selectEvents } from '../src/utils/events-cache';
import { createMockEnv, createMockKVNamespace } from './setup';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;
const NOW = 1_800_000_000;
const SEVERITIES = ['critical', 'high', 'warning', 'medium', 'info', 'low'];

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

describe('precomputed events == getActiveEvents (local D1)', () => {
  beforeAll(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('DELETE FROM sources').run();
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let s = 1; s <= 3; s++) {
      await DB.prepare("INSERT INTO sources (id, name, base_url, source_type, active) VALUES (?1, ?2, 'https://x.test', 'rss', 1)").bind(s, `S${s}`).run();
    }
    let article = 0;
    for (let e = 1; e <= 120; e++) {
      const status = e % 15 === 0 ? 'resolved' : 'active';
      await DB.prepare('INSERT INTO events (id, event_hash, title, severity, status, started_at) VALUES (?1, ?2, ?3, ?4, ?5, 1)')
        .bind(e, `hash-${e}`, `Event ${e}`, SEVERITIES[rnd(6)], status).run();
      const count = rnd(5); // 0..4 articles; 0 gives a NULL last_published_at
      for (let a = 0; a < count; a++) {
        article++;
        // Spread over 0..100h, hitting the 24h and 48h boundaries exactly now and then.
        const hoursAgo = [0, 5, 24, 30, 48, 49, 70, 100][rnd(8)];
        await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (?1, ?2, ?3, 't', 'https://x.test/a', ?4, 'processed')")
          .bind(article, `ext-${article}`, 1 + rnd(3), NOW - hoursAgo * 3600).run();
        await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(article, e).run();
      }
    }
  });

  it('matches the SQL list and summary for all 18 shapes', async () => {
    const client = new DbClient(DB);
    const rows = await client.getActiveEventStats();
    expect(rows.length).toBeGreaterThan(100);
    for (const shape of PRECOMPUTED_SHAPES) {
      const sql = await client.getActiveEvents(NOW, { freshness: shape.freshness, severity: shape.severity, sort: shape.sort });
      const mem = selectEvents(rows, NOW, shape);
      expect(mem.summary, JSON.stringify(shape)).toEqual(sql.summary);
      expect(mem.items.map((i) => i.hash), JSON.stringify(shape)).toEqual(sql.items.map((i) => i.hash));
      expect(mem.items.length).toBeLessThanOrEqual(50);
    }
  });
});

describe('lead image of an event (local D1)', () => {
  const H = 3600;
  const VERGE = 'https://platform.theverge.com/wp-content/uploads';
  let articleId = 9000;

  async function addArticle(eventId: number, sourceId: number, o: { image?: string | null; credit?: string | null; hoursAgo: number; relevance?: number | null }) {
    articleId++;
    await DB.prepare(
      "INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status, image_url, image_credit) VALUES (?1, ?2, ?3, 't', ?4, ?5, 'processed', ?6, ?7)"
    ).bind(articleId, `img-${articleId}`, sourceId, `https://www.example.test/a${articleId}`, NOW - o.hoursAgo * H, o.image ?? null, o.credit ?? null).run();
    if (o.relevance === undefined) {
      await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(articleId, eventId).run();
    } else {
      await DB.prepare('INSERT INTO article_events (article_raw_id, event_id, relevance_score) VALUES (?1, ?2, ?3)').bind(articleId, eventId, o.relevance).run();
    }
    return articleId;
  }

  beforeAll(async () => {
    // Storage is isolated per describe block: build the schema here, so only the events seeded below exist.
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('DELETE FROM sources').run();
    await DB.prepare("INSERT INTO sources (id, name, base_url, source_type, active) VALUES (11, 'The Verge', 'https://www.theverge.com', 'rss', 1), (12, 'TechCrunch', 'https://techcrunch.com', 'rss', 1)").run();
    for (const e of [1001, 1002, 1003, 1004, 1005]) {
      await DB.prepare("INSERT INTO events (id, event_hash, title, severity, status, started_at) VALUES (?1, ?2, ?3, 'critical', 'active', 1)").bind(e, `lead-${e}`, `Lead image event ${e}`).run();
    }
    // 1001: four candidates. Ranked by relevance (NULL last), then newest: 1.a3, 2.a2, 3.a1; the NULL-relevance one is cut.
    await addArticle(1001, 11, { image: `${VERGE}/a1.jpg`, credit: 'One', hoursAgo: 3, relevance: 1.0 });
    await addArticle(1001, 11, { image: `${VERGE}/a2.jpg`, credit: 'Two', hoursAgo: 10, relevance: 2.0 });
    await addArticle(1001, 11, { image: `${VERGE}/a3.jpg`, credit: 'Three', hoursAgo: 1, relevance: 2.0 });
    await addArticle(1001, 11, { image: `${VERGE}/a4.jpg`, hoursAgo: 0, relevance: null });
    // 1002: articles without an image (NULL and empty string).
    await addArticle(1002, 11, { image: null, hoursAgo: 1 });
    await addArticle(1002, 11, { image: '', hoursAgo: 2 });
    // 1003: the best article's host is not approved any more; the next one is used.
    await addArticle(1003, 11, { image: 'https://old-cdn.example.com/y.jpg', hoursAgo: 2, relevance: 2.0 });
    await addArticle(1003, 11, { image: `${VERGE}/ok.jpg`, credit: 'Ok', hoursAgo: 4, relevance: 1.0 });
    // 1004: the only image is from a source without approved hosts.
    await addArticle(1004, 12, { image: 'https://techcrunch.com/z.jpg', hoursAgo: 1 });
    // 1005: no articles at all.
  });

  it('returns at most 3 candidates per event, best first, in one statement for any number of events', async () => {
    const client = new DbClient(DB);
    const manyIds = [1001, 1002, 1003, 1004, 1005, ...Array.from({ length: 300 }, (_, i) => 50000 + i)];
    const rows = await client.getEventImageCandidates(manyIds);
    expect(EVENT_IMAGE_CANDIDATES_PER_EVENT).toBe(3);
    expect(rows.filter((r) => r.event_id === 1001).map((r) => r.image_credit)).toEqual(['Three', 'Two', 'One']);
    expect(rows.filter((r) => r.event_id === 1003).map((r) => r.image_url)).toEqual(['https://old-cdn.example.com/y.jpg', `${VERGE}/ok.jpg`]);
    expect(rows.filter((r) => r.event_id === 1004)).toHaveLength(1);
    expect(rows.some((r) => r.event_id === 1002 || r.event_id === 1005)).toBe(false);
    expect(rows.every((r) => typeof r.link === 'string' && typeof r.source === 'string')).toBe(true);
    expect(await client.getEventImageCandidates([])).toEqual([]);
  });

  it('picks the lead image per event: best valid candidate, null for the rest', async () => {
    const picked = await loadLeadImages(createMockEnv({ DB }), [1001, 1002, 1003, 1004, 1005]);
    expect([...picked.keys()].sort()).toEqual([1001, 1003]);
    expect(picked.get(1001)).toMatchObject({ image_url: `${VERGE}/a3.jpg`, image_credit: 'Three' });
    expect(picked.get(1001)?.image_link).toMatch(/^https:\/\/www\.example\.test\/a\d+$/);
    expect(picked.get(1003)).toMatchObject({ image_url: `${VERGE}/ok.jpg`, image_credit: 'Ok' });
    // The same rows give the same answer through the pure function.
    const rows = await new DbClient(DB).getEventImageCandidates([1001, 1003, 1004]);
    expect([...pickLeadImages(rows).keys()].sort()).toEqual([1001, 1003]);
  });

  it('the hourly precompute adds the images to every shape with exactly 2 D1 statements', async () => {
    const sqls: string[] = [];
    const counting = { prepare: (sql: string) => { sqls.push(sql); return DB.prepare(sql); }, batch: DB.batch.bind(DB) } as unknown as D1Database;
    const cache = createMockKVNamespace();
    const res = await precomputeEventsCache(createMockEnv({ DB: counting, CACHE: cache }), NOW, 0);
    expect(res).toEqual({ shapes: 18, written: 18, failed: 0, skipped: null });
    expect(sqls).toHaveLength(2);
    const stored = JSON.parse((await cache.get('active_events:')) as string);
    const byId = new Map<number, Record<string, unknown>>(stored.items.map((i: { id: number }) => [i.id, i]));
    expect([...byId.keys()].sort()).toEqual([1001, 1002, 1003, 1004, 1005]);
    expect(byId.get(1001)?.image_url).toBe(`${VERGE}/a3.jpg`);
    expect(byId.get(1003)?.image_url).toBe(`${VERGE}/ok.jpg`);
    for (const id of [1002, 1004, 1005]) {
      expect(byId.get(id)).toMatchObject({ image_url: null, image_credit: null, image_link: null });
    }
  });
});
