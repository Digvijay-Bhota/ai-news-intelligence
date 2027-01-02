import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { route } from '../src/router';
import { withCache, setCache, setCacheBestEffort, resetKvPutFailureLog } from '../src/utils/cache';
import { eventsShapeKey } from '../src/utils/events-cache';
import { createMockEnv, createMockD1Database, createMockKVNamespace } from './setup';

const LIMIT_ERROR = 'KV put() limit exceeded for the day.';

/** KV whose every put fails the way the free plan's daily write limit does. */
function kvWithoutWrites() {
  const cache = createMockKVNamespace();
  const put = vi.spyOn(cache, 'put').mockRejectedValue(new Error(LIMIT_ERROR));
  return { cache, put };
}

async function get(path: string, env: ReturnType<typeof createMockEnv>) {
  return route(new Request(`http://localhost${path}`, { headers: { 'CF-Connecting-IP': '203.0.113.9' } }), env);
}

const TOPICS = [
  { id: 1, name: 'AI Safety', slug: 'ai-safety', description: null, active: 1 },
  { id: 2, name: 'Robotics', slug: 'robotics', description: null, active: 1 },
];
const SOURCES = [
  { id: 1, name: 'Example Feed', feed_url: 'https://example.com/feed', base_url: 'https://example.com', source_type: 'rss',
    reliability_score: 0.8, fetch_interval_minutes: 60, active: 1, last_fetched_at: null, created_at: 1, updated_at: 1 },
];

/** D1 stand-in for topics and sources (the shared mock answers only lookups): counts each list statement. */
function listDb() {
  const state = { topicStatements: 0, sourceStatements: 0 };
  const db = {
    prepare(sql: string) {
      const stmt = {
        bind() { return stmt; },
        async first() { return null; },
        async run() { return { success: true, meta: { changes: 0 } }; },
        async all() {
          if (sql.includes('FROM topics')) { state.topicStatements += 1; return { results: TOPICS }; }
          if (sql.includes('FROM sources s')) { state.sourceStatements += 1; return { results: SOURCES }; }
          return { results: [] };
        },
      };
      return stmt;
    },
  };
  return { db: db as unknown as D1Database, state };
}

/** D1 stand-in for the events routes: counts the list statements and serves one active event. */
function eventsDb() {
  const state = { eventQueries: 0 };
  const db = {
    prepare(sql: string) {
      const stmt = {
        bind() { return stmt; },
        async first() { return sql.includes('rate_limit_logs') ? { request_count: 1 } : null; },
        async run() { return { success: true, meta: { changes: 0 } }; },
        async all() { return { results: [] }; },
      };
      return stmt;
    },
    async batch(stmts: unknown[]) {
      state.eventQueries += 1;
      return stmts.map((_s, i) => ({
        results: i === 0
          ? [{ total: 1, developing: 1, active: 0, stale: 0 }]
          : [{ hash: 'h1', title: 'Model release', description: null, severity: 'info', started_at: 1, article_count: 3, last_published_at: Math.floor(Date.now() / 1000) }],
      }));
    },
  };
  return { db: db as unknown as D1Database, state };
}

describe('request-path KV writes fail open', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetKvPutFailureLog();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  describe('with KV.put throwing', () => {
    it('GET /api/v1/topics answers 200 with the D1 data', async () => {
      const { cache, put } = kvWithoutWrites();
      const { db } = listDb();
      const res = await get('/api/v1/topics', createMockEnv({ DB: db, CACHE: cache }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { slug: string }[] };
      expect(body.success).toBe(true);
      expect(body.data.map((t) => t.slug)).toEqual(['ai-safety', 'robotics']);
      expect(put).toHaveBeenCalledTimes(1);
    });

    it('GET /api/v1/sources answers 200 with the D1 data', async () => {
      const { cache, put } = kvWithoutWrites();
      const { db } = listDb();
      const res = await get('/api/v1/sources', createMockEnv({ DB: db, CACHE: cache }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { name: string }[] };
      expect(body.success).toBe(true);
      expect(body.data.map((s) => s.name)).toEqual(['Example Feed']);
      expect(put).toHaveBeenCalledTimes(1);
    });

    it('GET /api/v1/events answers 200 for the default shape (D1 fallback) and a derived shape', async () => {
      const { cache } = kvWithoutWrites();
      const { db, state } = eventsDb();
      const env = createMockEnv({ DB: db, CACHE: cache });

      const first = await get('/api/v1/events', env);
      expect(first.status).toBe(200);
      expect(((await first.json()) as any).data.items).toHaveLength(1);

      // Nothing was stored, so the precomputed shape is derived from the default shape's D1 fallback.
      const filtered = await get('/api/v1/events?freshness=developing', env);
      expect(filtered.status).toBe(200);
      expect(((await filtered.json()) as any).data.items).toHaveLength(1);
      expect(state.eventQueries).toBe(2);
    });

    it('logs the failed put once per isolate, with the cache name and no key detail', async () => {
      const { cache } = kvWithoutWrites();
      const env = createMockEnv({ CACHE: cache });
      for (const key of ['feed:q=secret-search-term', 'feed:limit=20', 'topics:']) {
        await expect(withCache(key, async () => ({ ok: true }), env, 600)).resolves.toEqual({ ok: true });
      }
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(JSON.parse(line)).toEqual({ event: 'kv_put_failed_fail_open', cache: 'feed', error: LIMIT_ERROR });
      expect(line).not.toContain('secret-search-term');
    });

    it('setCacheBestEffort reports the failure; setCache still rejects so the precompute counts failed puts', async () => {
      const { cache } = kvWithoutWrites();
      const env = createMockEnv({ CACHE: cache });
      await expect(setCacheBestEffort('k', { a: 1 }, env, 60)).resolves.toBe(false);
      await expect(setCache('k', { a: 1 }, env, 60)).rejects.toThrow(LIMIT_ERROR);
    });

    it('a missing KV binding is also served uncached', async () => {
      const env = createMockEnv({ CACHE: undefined as unknown as KVNamespace });
      await expect(withCache('topics:', async () => [1, 2], env, 600)).resolves.toEqual([1, 2]);
    });
  });

  describe('no request-path put when a fresh value exists', () => {
    it('topics and sources are written once (3,600 s TTL) and then served from KV', async () => {
      const cache = createMockKVNamespace();
      const put = vi.spyOn(cache, 'put');
      const { db, state } = listDb();
      const env = createMockEnv({ DB: db, CACHE: cache });

      for (let i = 0; i < 3; i++) expect((await get('/api/v1/topics', env)).status).toBe(200);
      for (let i = 0; i < 3; i++) expect((await get('/api/v1/sources', env)).status).toBe(200);

      expect(put).toHaveBeenCalledTimes(2);
      expect(put.mock.calls.map((c) => [c[0], c[2]])).toEqual([
        ['topics:', { expirationTtl: 3600 }],
        ['sources:', { expirationTtl: 3600 }],
      ]);
      expect(state).toEqual({ topicStatements: 1, sourceStatements: 1 });
    });

    it('a stored events shape is served with no put and no D1 statement', async () => {
      const cache = createMockKVNamespace();
      const stored = { items: [], summary: { total: 0, developing: 0, active: 0, stale: 0 }, generated_at: 1 };
      const bundle = { ...stored, shapes: { [eventsShapeKey({ freshness: 'active' })]: [] } };
      await cache.put('active_events:all', JSON.stringify(bundle), { expirationTtl: 86400 });
      const put = vi.spyOn(cache, 'put');
      const { db, state } = eventsDb();

      const res = await get('/api/v1/events?freshness=active', createMockEnv({ DB: db, CACHE: cache }));
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).data.generated_at).toBe(1);
      expect(put).not.toHaveBeenCalled();
      expect(state.eventQueries).toBe(0);
    });

    it('the default events shape is written once on a miss and not again', async () => {
      const cache = createMockKVNamespace();
      const put = vi.spyOn(cache, 'put');
      const { db } = eventsDb();
      const env = createMockEnv({ DB: db, CACHE: cache });
      await get('/api/v1/events', env);
      await get('/api/v1/events', env);
      expect(put).toHaveBeenCalledTimes(1);
    });

    it('withCache returns a stored value without calling the fetcher or put', async () => {
      const cache = createMockKVNamespace();
      await cache.put('k', JSON.stringify({ v: 1 }), { expirationTtl: 60 });
      const put = vi.spyOn(cache, 'put');
      const fetcher = vi.fn(async () => ({ v: 2 }));
      await expect(withCache('k', fetcher, createMockEnv({ CACHE: cache }), 60)).resolves.toEqual({ v: 1 });
      expect(fetcher).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    });
  });

  describe('a null result is not stored', () => {
    it('withCache never puts null or undefined (getCache reads a stored null as a miss)', async () => {
      const cache = createMockKVNamespace();
      const put = vi.spyOn(cache, 'put');
      const env = createMockEnv({ CACHE: cache });
      const fetcher = vi.fn(async () => null);
      await withCache('article_detail:id=1', fetcher, env, 900);
      await withCache('article_detail:id=1', fetcher, env, 900);
      await withCache('k', async () => undefined, env, 900);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(put).not.toHaveBeenCalled();
    });

    it('GET /api/v1/events/<unknown hash> answers 404 without a put, however often it is asked', async () => {
      const cache = createMockKVNamespace();
      const put = vi.spyOn(cache, 'put');
      const env = createMockEnv({ DB: createMockD1Database(true), CACHE: cache });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      for (let i = 0; i < 3; i++) expect((await get('/api/v1/events/no-such-event', env)).status).toBe(404);
      expect(put).not.toHaveBeenCalled();
    });
  });
});
