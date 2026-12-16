/// <reference types="vite/client" />
/**
 * /api/v1/feed/for-you and /api/v1/feed/since-last-seen include lead image fields
 * (using the same batched candidate selection + host allow-list rule as /api/v1/events)
 * and event category, with at most one batched D1 statement and zero KV operations.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see events-precompute-d1.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { EVENT_IMAGE_CANDIDATES_SQL } from '../src/db/client';
import { route } from '../src/router';
import { buildSignedRequest } from '../src/utils/hmac';
import type { EventsPayload } from '../src/utils/events-cache';
import { createMockEnv, createMockKVNamespace, TEST_SECRET } from './setup';
import type { ApiResponse, Env, PersonalizedFeedResult, SinceLastSeenFeedResult } from '../src/types';

const bindings = workerEnv as unknown as { DB: D1Database; CACHE: KVNamespace };
const DB = bindings.DB;
const VERGE = 'https://platform.theverge.com/uploads';

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

let nonce = 0;
async function getSigned<T>(path: string, userId: string, env: Env): Promise<T> {
  const ts = Math.floor(Date.now() / 1000);
  const req = await buildSignedRequest(
    new Request(`http://localhost${path}`, {
      method: 'GET',
      headers: { 'X-Authenticated-User-Id': userId },
    }),
    TEST_SECRET,
    `fy-media-${++nonce}`,
    ts
  );
  const res = await route(req, env);
  expect(res.status).toBe(200);
  return ((await res.json()) as ApiResponse<T>).data as T;
}

function createInstrumentedImageDb() {
  const stats = { imageQueryCount: 0, boundIdsCount: 0, imageRowsRead: 0 };
  const db = {
    prepare: (sql: string) => {
      const stmt = DB.prepare(sql);
      if (sql !== EVENT_IMAGE_CANDIDATES_SQL) return stmt;
      const origBind = stmt.bind.bind(stmt);
      return {
        ...stmt,
        bind: (...args: unknown[]) => {
          stats.imageQueryCount++;
          stats.boundIdsCount = (JSON.parse(String(args[0])) as number[]).length;
          const bound = origBind(...args);
          const origAll = bound.all.bind(bound);
          return {
            ...bound,
            all: async <T>() => {
              const res = await origAll<T>();
              stats.imageRowsRead += Number((res.meta as { rows_read?: number } | undefined)?.rows_read ?? 0);
              return res;
            },
          };
        },
      };
    },
    batch: DB.batch.bind(DB),
  } as unknown as D1Database;
  return { db, stats };
}

describe('For You and Since-Last-Seen lead images & category (local D1)', () => {
  let env: Env;
  const nowSec = Math.floor(Date.now() / 1000);

  beforeAll(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
  });

  beforeEach(async () => {
    for (const tbl of ['article_topics', 'article_events', 'articles_raw', 'events', 'topics', 'sources', 'user_event_reads', 'user_follows', 'users']) {
      await DB.prepare(`DELETE FROM ${tbl}`).run();
    }
    await DB.prepare(
      "INSERT INTO sources (id, name, base_url, source_type, active) VALUES (1, 'The Verge', 'https://www.theverge.com', 'rss', 1), (2, 'TechCrunch', 'https://techcrunch.com', 'rss', 1)"
    ).run();
    await DB.prepare("INSERT INTO topics (id, name, slug, active) VALUES (1, 'Artificial Intelligence', 'artificial-intelligence', 1)").run();

    await DB.prepare('INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES (?1, ?2, ?2, ?3)')
      .bind('user-caught-up', nowSec, nowSec + 1000)
      .run();
    await DB.prepare('INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES (?1, ?2, ?2, ?3)')
      .bind('user-updates', nowSec - 7200, nowSec - 3600)
      .run();

    // Event 1: unapproved best candidate skipped, falls back to approved Verge candidate; title maps to 'ai'.
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, status, started_at) VALUES (1, 'hash-ev-1', 'OpenAI Releases Seed3D 3.0', 'Desc 1', 'high', 'active', ?1)")
      .bind(nowSec - 1800)
      .run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status, image_url, image_credit) VALUES (101, 'ext-101', 1, 'A1', 'https://www.theverge.com/a1', ?1, 'processed', 'https://unapproved.example.com/bad.jpg', 'Bad')")
      .bind(nowSec - 1200)
      .run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status, image_url, image_credit) VALUES (102, 'ext-102', 1, 'A2', 'https://www.theverge.com/a2', ?1, 'processed', ?2, 'Verge Desk')")
      .bind(nowSec - 1500, `${VERGE}/lead-1.jpg`)
      .run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id, relevance_score) VALUES (101, 1, 2.0), (102, 1, 1.0)').run();
    await DB.prepare('INSERT INTO article_topics (article_raw_id, topic_id) VALUES (102, 1)').run();

    // Event 2: no valid image (unapproved TechCrunch host), category from title fallback ('business').
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, status, started_at) VALUES (2, 'hash-ev-2', 'Startup Acquisition Talks', 'Desc 2', 'medium', 'active', ?1)")
      .bind(nowSec - 2400)
      .run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status, image_url, image_credit) VALUES (103, 'ext-103', 2, 'A3', 'https://techcrunch.com/a3', ?1, 'processed', 'https://techcrunch.com/nope.jpg', 'TC')")
      .bind(nowSec - 2000)
      .run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id, relevance_score) VALUES (103, 2, 1.0)').run();

    // Event 3: neither image nor matching topic/title -> null image fields and category: null.
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, status, started_at) VALUES (3, 'hash-ev-3', 'Quiet Community Notice', 'Desc 3', 'low', 'active', ?1)")
      .bind(nowSec - 3000)
      .run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status, image_url, image_credit) VALUES (104, 'ext-104', 1, 'A4', 'https://www.theverge.com/a4', ?1, 'processed', NULL, NULL)")
      .bind(nowSec - 2800)
      .run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id, relevance_score) VALUES (104, 3, 1.0)').run();

    // Event 4: has 'artificial-intelligence' topic, but title has no keyword -> must return null like /api/v1/events.
    await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, status, started_at) VALUES (4, 'hash-ev-4', 'Release of Seed3D 3.0', 'Desc 4', 'medium', 'active', ?1)")
      .bind(nowSec - 3100)
      .run();
    await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status, image_url, image_credit) VALUES (105, 'ext-105', 1, 'A5', 'https://www.theverge.com/a5', ?1, 'processed', NULL, NULL)")
      .bind(nowSec - 2900)
      .run();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id, relevance_score) VALUES (105, 4, 1.0)').run();
    await DB.prepare('INSERT INTO article_topics (article_raw_id, topic_id) VALUES (105, 1)').run();

    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  it('adds image fields and category to /api/v1/feed/for-you with 1 batched query and 0 KV operations', async () => {
    const { db: instrumentedDb, stats } = createInstrumentedImageDb();

    const getSpy = vi.spyOn(bindings.CACHE, 'get');
    const putSpy = vi.spyOn(bindings.CACHE, 'put');
    const deleteSpy = vi.spyOn(bindings.CACHE, 'delete');

    const data = await getSigned<PersonalizedFeedResult>(
      '/api/v1/feed/for-you',
      'user-updates',
      { ...env, DB: instrumentedDb }
    );

    expect(getSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();

    expect(stats.imageQueryCount).toBe(1);
    expect(stats.imageRowsRead).toBeGreaterThan(0);

    const byHash = new Map(data.items.map((item) => [item.hash, item]));
    expect(byHash.get('hash-ev-1')).toMatchObject({
      id: 1,
      hash: 'hash-ev-1',
      title: 'OpenAI Releases Seed3D 3.0',
      category: 'ai',
      image_url: `${VERGE}/lead-1.jpg`,
      image_credit: 'Verge Desk',
      image_link: 'https://www.theverge.com/a2',
      topics: ['artificial-intelligence'],
      sources: ['The Verge'],
    });
    expect(byHash.get('hash-ev-2')).toMatchObject({
      id: 2,
      hash: 'hash-ev-2',
      category: 'business',
      image_url: null,
      image_credit: null,
      image_link: null,
    });
    expect(byHash.get('hash-ev-3')).toMatchObject({
      id: 3,
      hash: 'hash-ev-3',
      category: null,
      image_url: null,
      image_credit: null,
      image_link: null,
    });
    expect(byHash.get('hash-ev-4')).toMatchObject({
      id: 4,
      hash: 'hash-ev-4',
      category: null,
      topics: ['artificial-intelligence'],
      image_url: null,
      image_credit: null,
      image_link: null,
    });
  });

  it('adds image fields and category to /api/v1/feed/since-last-seen and skips image query when caught up', async () => {
    const sqlCalls: string[] = [];
    const countingDb = {
      prepare: (sql: string) => {
        sqlCalls.push(sql);
        return DB.prepare(sql);
      },
      batch: DB.batch.bind(DB),
    } as unknown as D1Database;

    const updates = await getSigned<SinceLastSeenFeedResult>(
      '/api/v1/feed/since-last-seen',
      'user-updates',
      { ...env, DB: countingDb }
    );
    expect(sqlCalls.filter((s) => s === EVENT_IMAGE_CANDIDATES_SQL)).toHaveLength(1);
    const byHash = new Map(updates.items.map((item) => [item.hash, item]));
    expect(byHash.get('hash-ev-1')).toMatchObject({
      category: 'ai',
      image_url: `${VERGE}/lead-1.jpg`,
      image_credit: 'Verge Desk',
      image_link: 'https://www.theverge.com/a2',
    });
    expect(byHash.get('hash-ev-2')).toMatchObject({
      category: 'business',
      image_url: null,
      image_credit: null,
      image_link: null,
    });
    expect(byHash.get('hash-ev-4')).toMatchObject({
      category: null,
      topics: ['artificial-intelligence'],
      image_url: null,
      image_credit: null,
      image_link: null,
    });

    // Caught up: 0 items -> 0 image queries.
    sqlCalls.length = 0;
    const empty = await getSigned<SinceLastSeenFeedResult>(
      '/api/v1/feed/since-last-seen',
      'user-caught-up',
      { ...env, DB: countingDb }
    );
    expect(empty.items).toEqual([]);
    expect(sqlCalls.filter((s) => s === EVENT_IMAGE_CANDIDATES_SQL)).toHaveLength(0);
  });

  it('returns identical category across /api/v1/events, /api/v1/feed/for-you, and /api/v1/feed/since-last-seen', async () => {
    const eventsRes = await route(
      new Request('http://localhost/api/v1/events', { method: 'GET' }),
      { ...env, CACHE: createMockKVNamespace() }
    );
    expect(eventsRes.status).toBe(200);
    const eventsPayload = ((await eventsRes.json()) as ApiResponse<EventsPayload>).data!;
    const eventsCat = new Map(eventsPayload.items.map((e) => [e.hash, e.category]));

    const forYou = await getSigned<PersonalizedFeedResult>('/api/v1/feed/for-you', 'user-updates', env);
    const forYouCat = new Map(forYou.items.map((e) => [e.hash, e.category]));

    const sinceLastSeen = await getSigned<SinceLastSeenFeedResult>('/api/v1/feed/since-last-seen', 'user-updates', env);
    const slsCat = new Map(sinceLastSeen.items.map((e) => [e.hash, e.category]));

    for (const [hash, expected] of [
      ['hash-ev-1', 'ai'],
      ['hash-ev-2', 'business'],
      ['hash-ev-3', null],
      ['hash-ev-4', null],
    ] as const) {
      expect(eventsCat.get(hash), `${hash} on /api/v1/events`).toBe(expected);
      expect(forYouCat.get(hash), `${hash} on /api/v1/feed/for-you`).toBe(eventsCat.get(hash));
      expect(slsCat.get(hash), `${hash} on /api/v1/feed/since-last-seen`).toBe(eventsCat.get(hash));
    }
  });

  it('bounds lead-image lookup to 20 ids on ?limit=50, stays below 1,500 rows_read at p90=2 on both feeds, and fails open', async () => {
    for (const tbl of ['article_topics', 'article_events', 'articles_raw', 'events']) {
      await DB.prepare(`DELETE FROM ${tbl}`).run();
    }

    // 50 active events each with 2 valid image articles (production p90 = 2 articles/event across recent top 50).
    let artId = 1000;
    for (let e = 1; e <= 50; e++) {
      await DB.prepare("INSERT INTO events (id, event_hash, title, description, severity, status, started_at) VALUES (?1, ?2, ?3, 'Desc', 'medium', 'active', ?4)")
        .bind(e, `p90-ev-${e}`, `OpenAI Event ${e}`, nowSec - 1800 - e)
        .run();
      for (let a = 1; a <= 2; a++) {
        artId++;
        await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status, image_url, image_credit) VALUES (?1, ?2, 1, 'Story', ?3, ?4, 'processed', ?5, 'Verge Desk')")
          .bind(artId, `p90-ext-${artId}`, `https://www.theverge.com/a${artId}`, nowSec - 900 - e * 10 - a, `${VERGE}/p90-${e}-${a}.jpg`)
          .run();
        await DB.prepare('INSERT INTO article_events (article_raw_id, event_id, relevance_score) VALUES (?1, ?2, ?3)')
          .bind(artId, e, a === 1 ? 2.0 : 1.0)
          .run();
      }
    }

    const unclamped50 = await DB.prepare(EVENT_IMAGE_CANDIDATES_SQL)
      .bind(JSON.stringify(Array.from({ length: 50 }, (_, i) => i + 1)))
      .all();
    const unclamped50RowsRead = Number((unclamped50.meta as { rows_read?: number } | undefined)?.rows_read ?? 0);

    const measured: Record<string, number> = {};
    for (const feedPath of ['/api/v1/feed/for-you', '/api/v1/feed/since-last-seen'] as const) {
      const { db: db20, stats: stats20 } = createInstrumentedImageDb();
      const page20 = await getSigned<PersonalizedFeedResult | SinceLastSeenFeedResult>(
        `${feedPath}?limit=20`,
        'user-updates',
        { ...env, DB: db20 }
      );
      expect(page20.items).toHaveLength(20);
      expect(stats20.imageQueryCount).toBe(1);
      expect(stats20.boundIdsCount).toBe(20);
      expect(stats20.imageRowsRead).toBeGreaterThan(0);
      expect(stats20.imageRowsRead).toBeLessThan(1500);

      const { db: db50, stats: stats50 } = createInstrumentedImageDb();
      const page50 = await getSigned<PersonalizedFeedResult | SinceLastSeenFeedResult>(
        `${feedPath}?limit=50`,
        'user-updates',
        { ...env, DB: db50 }
      );
      expect(page50.items).toHaveLength(50);
      expect(stats50.imageQueryCount).toBe(1);
      expect(stats50.boundIdsCount).toBe(20);
      expect(stats50.imageRowsRead).toBeLessThan(unclamped50RowsRead);
      expect(stats50.imageRowsRead).toBeLessThan(1500);
      expect(page50.items.slice(0, 20).every((item) => item.image_url !== null)).toBe(true);
      expect(page50.items.slice(20).every((item) => item.image_url === null && item.image_credit === null && item.image_link === null)).toBe(true);

      measured[`${feedPath}:20`] = stats20.imageRowsRead;
      measured[`${feedPath}:50`] = stats50.imageRowsRead;
    }

    console.info(`[for-you-media] p90=2: unclamped_50_ids=${unclamped50RowsRead}, clamped=${JSON.stringify(measured)}`);

    // Fail-open when the image candidate query throws: feed still returns 200 with null image fields.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failingImageDb = {
      prepare: (sql: string) => {
        if (sql === EVENT_IMAGE_CANDIDATES_SQL) {
          return {
            bind: () => ({
              all: async () => {
                throw new Error('simulated D1 image query failure');
              },
            }),
          };
        }
        return DB.prepare(sql);
      },
      batch: DB.batch.bind(DB),
    } as unknown as D1Database;

    const failOpen = await getSigned<PersonalizedFeedResult>(
      '/api/v1/feed/for-you?limit=5',
      'user-updates',
      { ...env, DB: failingImageDb }
    );
    expect(failOpen.items).toHaveLength(5);
    expect(failOpen.items[0]).toMatchObject({ image_url: null, image_credit: null, image_link: null });
    warnSpy.mockRestore();
  });
});
