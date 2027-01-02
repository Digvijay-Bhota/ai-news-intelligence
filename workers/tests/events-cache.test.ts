import { describe, it, expect, vi, afterEach } from 'vitest';
import { route } from '../src/router';
import { pruneRateLimitLogs, RATE_LIMIT_PRUNE_BATCH } from '../src/utils/rate-limiter';
import { createMockEnv, createMockKVNamespace, TEST_SECRET } from './setup';
import { buildSignedRequest } from '../src/utils/hmac';
import { EVENTS_BUNDLE_KEY, PRECOMPUTED_SHAPES, buildEventsBundle, eventsShapeKey } from '../src/utils/events-cache';

/** D1 stand-in: counts statements, answers rate limits, and serves a fixed events list + summary. */
function makeDb() {
  const state = { eventQueries: 0, statements: [] as string[] };
  const db = {
    prepare(sql: string) {
      const stmt = {
        bind() { return stmt; },
        async first() { return sql.includes('rate_limit_logs') ? { request_count: 1 } : null; },
        async run() { state.statements.push(sql); return { success: true, meta: { changes: 0 } }; },
        async all() { return { results: [] }; },
        _sql: sql,
      };
      return stmt;
    },
    async batch(stmts: { _sql: string }[]) {
      state.eventQueries += 1;
      return stmts.map((_s, i) => ({
        results: i === 0
          ? [{ total: 2, developing: 1, active: 1, stale: 0 }]
          : [
              { hash: 'h1', title: 'Model release', description: null, severity: 'info', started_at: 1, article_count: 3, last_published_at: Math.floor(Date.now() / 1000) },
            ],
      }));
    },
  };
  return { db: db as unknown as D1Database, state };
}

let nonce = 0;
async function get(path: string, env: ReturnType<typeof createMockEnv>) {
  const req = new Request(`http://localhost${path}`, { headers: { 'CF-Connecting-IP': '203.0.113.9' } });
  const signed = await buildSignedRequest(req, TEST_SECRET, `ev-nonce-${++nonce}`, Math.floor(Date.now() / 1000));
  return route(signed, env);
}

describe('GET /api/v1/events KV cache', () => {
  afterEach(() => vi.restoreAllMocks());

  it('serves the default shape from KV after one D1 batch, writing KV once with a 24 h TTL', async () => {
    const { db, state } = makeDb();
    const cache = createMockKVNamespace();
    const putSpy = vi.spyOn(cache, 'put');
    const env = createMockEnv({ DB: db, CACHE: cache });

    const first = await get('/api/v1/events', env);
    const second = await get('/api/v1/events', env);
    expect(first.status).toBe(200);
    expect(await second.json()).toEqual(await first.json());
    expect(state.eventQueries).toBe(1);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0][2]).toEqual({ expirationTtl: 86400 });
  });

  it('cached payload holds only the shared list and summary, nothing per visitor', async () => {
    const { db } = makeDb();
    const cache = createMockKVNamespace();
    const putSpy = vi.spyOn(cache, 'put');
    const env = createMockEnv({ DB: db, CACHE: cache });
    await get('/api/v1/events', env);
    const key = putSpy.mock.calls[0][0] as string;
    const stored = JSON.parse(putSpy.mock.calls[0][1] as string);
    expect(key).toBe('active_events:');
    expect(Object.keys(stored).sort()).toEqual(['generated_at', 'items', 'summary']);
    expect(JSON.stringify(stored)).not.toMatch(/203\.0\.113\.9|user|nonce|signature|cookie/i);
  });

  it('treats sort=priority as the default shape', async () => {
    const { db, state } = makeDb();
    const env = createMockEnv({ DB: db, CACHE: createMockKVNamespace() });
    await get('/api/v1/events', env);
    await get('/api/v1/events?sort=priority', env);
    expect(state.eventQueries).toBe(1);
  });

  it('serves every precomputed shape from KV with zero D1 statements', async () => {
    const { db, state } = makeDb();
    const cache = createMockKVNamespace();
    const prepareSpy = vi.spyOn(db, 'prepare');
    const env = createMockEnv({ DB: db, CACHE: cache });
    const payload = { items: [], summary: { total: 0, developing: 0, active: 0, stale: 0 } };
    await cache.put('active_events:', JSON.stringify(payload));
    await cache.put(EVENTS_BUNDLE_KEY, JSON.stringify(buildEventsBundle(PRECOMPUTED_SHAPES, PRECOMPUTED_SHAPES.map(() => payload as never))));
    prepareSpy.mockClear();
    const queries = ['', '?sort=recent', '?freshness=active', '?severity=high', '?freshness=stale&sort=coverage'];
    for (const q of queries) {
      const res = await get(`/api/v1/events${q}`, env);
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).data).toEqual(payload);
    }
    expect(state.eventQueries).toBe(0);
    // Only the public rate limiter touches D1; no events statement is prepared.
    const sqls = prepareSpy.mock.calls.map((c) => String(c[0]));
    expect(sqls.filter((q) => /FROM events|active_events/i.test(q))).toEqual([]);
  });

  /** A default-shape payload with five events (hash, severity, freshness, article_count, last_published_at). */
  function seedDefault(cache: KVNamespace, generatedAt = Math.floor(Date.now() / 1000)) {
    const mk = (id: number, severity: string, freshness: string, article_count: number, last: number | null) => ({
      id, hash: `e${id}`, title: `Event ${id}`, description: null, severity, started_at: 1, article_count,
      source_count: 1, first_published_at: last, last_published_at: last, category: null, freshness,
    });
    const payload = {
      items: [
        mk(1, 'high', 'developing', 4, 5000),
        mk(2, 'high', 'active', 2, 9000),
        mk(3, 'critical', 'active', 6, 1000),
        mk(4, 'medium', 'developing', 1, 7000),
        mk(5, 'high', 'stale', 3, null),
      ],
      summary: { total: 99, developing: 2, active: 2, stale: 1 },
      generated_at: generatedAt,
    };
    return cache.put('active_events:', JSON.stringify(payload)).then(() => payload);
  }
  const hashes = async (res: Response) => ((await res.json()) as any).data.items.map((i: any) => i.hash);

  it('cold start: every valid shape answers 200 with one default D1 batch, then zero D1', async () => {
    const { db, state } = makeDb();
    const cache = createMockKVNamespace();
    const putSpy = vi.spyOn(cache, 'put');
    const env = createMockEnv({ DB: db, CACHE: cache });
    const queries = ['', '?severity=info', '?freshness=active&sort=recent', '?min_articles=2', '?freshness=active&severity=info', '?severity=info&sort=coverage'];
    for (const q of queries) expect((await get(`/api/v1/events${q}`, env)).status).toBe(200);
    expect(state.eventQueries).toBe(1);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0][0]).toBe('active_events:');
  });

  it('serves a stale entry however old it is, without D1 or a rewrite', async () => {
    const { db, state } = makeDb();
    const cache = createMockKVNamespace();
    const old = Math.floor(Date.now() / 1000) - 23 * 3600;
    const payload = await seedDefault(cache, old);
    await cache.put(EVENTS_BUNDLE_KEY, JSON.stringify({ generated_at: old, summary: payload.summary, items: [payload.items[0]], shapes: { [eventsShapeKey({ severity: 'high' })]: [1] } }));
    const putSpy = vi.spyOn(cache, 'put');
    const env = createMockEnv({ DB: db, CACHE: cache });
    const def = (await (await get('/api/v1/events', env)).json()) as any;
    expect(def.data.generated_at).toBe(old);
    expect(def.data.items).toHaveLength(5);
    expect(await hashes(await get('/api/v1/events?severity=high', env))).toEqual(['e1']);
    expect(state.eventQueries).toBe(0);
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('filters in memory over the default items for shapes that are not precomputed, with the default summary and no D1', async () => {
    const { db, state } = makeDb();
    const cache = createMockKVNamespace();
    const payload = await seedDefault(cache);
    const putSpy = vi.spyOn(cache, 'put');
    const env = createMockEnv({ DB: db, CACHE: cache });

    const minRes = await get('/api/v1/events?min_articles=3', env);
    expect(minRes.status).toBe(200);
    expect(await hashes(minRes)).toEqual(['e1', 'e3', 'e5']);
    expect(((await (await get('/api/v1/events?min_articles=3', env)).json()) as any).data.summary).toEqual(payload.summary);

    expect(await hashes(await get('/api/v1/events?freshness=active&severity=high', env))).toEqual(['e2']);
    expect(await hashes(await get('/api/v1/events?severity=high&sort=recent', env))).toEqual(['e2', 'e1', 'e5']);
    expect(await hashes(await get('/api/v1/events?severity=high&sort=coverage', env))).toEqual(['e1', 'e5', 'e2']);
    expect(await hashes(await get('/api/v1/events?severity=high&freshness=developing&min_articles=5', env))).toEqual([]);
    // A precomputed shape missing from KV is filtered the same way.
    expect(await hashes(await get('/api/v1/events?freshness=developing', env))).toEqual(['e1', 'e4']);
    expect(await hashes(await get('/api/v1/events?sort=coverage', env))).toEqual(['e3', 'e1', 'e5', 'e2', 'e4']);
    expect(state.eventQueries).toBe(0);
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('still rejects invalid values with 400, before any D1 or KV access', async () => {
    const { db, state } = makeDb();
    const cache = createMockKVNamespace();
    const getSpy = vi.spyOn(cache, 'get');
    const env = createMockEnv({ DB: db, CACHE: cache });
    for (const q of ['?freshness=bogus', '?severity=bogus', '?sort=bogus', '?min_articles=abc', '?min_articles=-1', '?min_articles=1.5']) {
      expect((await get(`/api/v1/events${q}`, env)).status).toBe(400);
    }
    expect(state.eventQueries).toBe(0);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('treats min_articles=0 as the default shape', async () => {
    const { db, state } = makeDb();
    const env = createMockEnv({ DB: db, CACHE: createMockKVNamespace() });
    expect((await get('/api/v1/events?min_articles=0', env)).status).toBe(200);
    expect(state.eventQueries).toBe(1);
  });

  it('falls back to D1 when KV get and put both fail', async () => {
    const { db, state } = makeDb();
    const cache = createMockKVNamespace();
    vi.spyOn(cache, 'get').mockRejectedValue(new Error('KV down'));
    vi.spyOn(cache, 'put').mockRejectedValue(new Error('KV put limit exceeded'));
    const env = createMockEnv({ DB: db, CACHE: cache });
    const res = await get('/api/v1/events', env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.items).toHaveLength(1);
    expect(state.eventQueries).toBe(1);
  });
});

describe('GET /api/v1/events default-shape D1 fallback: lead images', () => {
  afterEach(() => vi.restoreAllMocks());

  const NOW_S = () => Math.floor(Date.now() / 1000);
  function dbWithItems(imageRows: unknown[]) {
    const state = { imageStatements: 0, imageBinds: [] as unknown[][], batches: 0 };
    const db = {
      prepare(sql: string) {
        const stmt = {
          bind(...params: unknown[]) { if (sql.includes('json_each')) state.imageBinds.push(params); return stmt; },
          async first() { return sql.includes('rate_limit_logs') ? { request_count: 1 } : null; },
          async run() { return { success: true, meta: { changes: 0 } }; },
          async all() {
            if (sql.includes('json_each')) { state.imageStatements += 1; return { results: imageRows }; }
            return { results: [] };
          },
        };
        return stmt;
      },
      async batch(stmts: unknown[]) {
        state.batches += 1;
        return stmts.map((_s, i) => ({
          results: i === 0
            ? [{ total: 2, developing: 1, active: 1, stale: 0 }]
            : [
                { id: 7, hash: 'h7', title: 'Model release', description: null, severity: 'info', started_at: 1, article_count: 3, last_published_at: NOW_S() },
                { id: 8, hash: 'h8', title: 'Another story', description: null, severity: 'info', started_at: 1, article_count: 2, last_published_at: NOW_S() },
              ],
        }));
      },
    };
    return { db: db as unknown as D1Database, state };
  }

  it('adds the lead image with one extra statement for all listed events, and serves it from KV afterwards', async () => {
    const { db, state } = dbWithItems([
      { event_id: 7, image_url: 'https://platform.theverge.com/a.jpg', image_credit: 'Credit', link: 'https://www.theverge.com/a', source: 'The Verge' },
    ]);
    const env = createMockEnv({ DB: db, CACHE: createMockKVNamespace() });
    const first = (await (await get('/api/v1/events', env)).json()) as any;
    const second = (await (await get('/api/v1/events', env)).json()) as any;
    expect(state.batches).toBe(1);
    expect(state.imageStatements).toBe(1);
    expect(JSON.parse(state.imageBinds[0][0] as string)).toEqual([7, 8]);
    expect(first.data.items[0]).toMatchObject({ id: 7, image_url: 'https://platform.theverge.com/a.jpg', image_credit: 'Credit', image_link: 'https://www.theverge.com/a' });
    expect(first.data.items[1]).toMatchObject({ id: 8, image_url: null, image_credit: null, image_link: null });
    expect(second).toEqual(first);
    expect(state.imageStatements).toBe(1);
  });

  it('serves the list without images when the image statement fails, and derives other shapes with the image fields', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db } = dbWithItems([]);
    const failing = {
      ...(db as unknown as Record<string, unknown>),
      prepare(sql: string) {
        if (sql.includes('json_each')) throw new Error('D1 image query failed');
        return (db as unknown as { prepare: (s: string) => unknown }).prepare(sql);
      },
      batch: (db as unknown as { batch: (s: unknown[]) => unknown }).batch,
    } as unknown as D1Database;
    const env = createMockEnv({ DB: failing, CACHE: createMockKVNamespace() });
    const res = await get('/api/v1/events?min_articles=2', env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data.items.map((i: { id: number }) => i.id)).toEqual([7, 8]);
    expect(body.data.items.every((i: { image_url: unknown }) => i.image_url === null)).toBe(true);
  });
});

describe('pruneRateLimitLogs', () => {
  function capture() {
    const calls: { sql: string; params: unknown[] }[] = [];
    const db = {
      prepare(sql: string) {
        const stmt = {
          bind(...params: unknown[]) { calls.push({ sql, params }); return stmt; },
          async run() { return { success: true, meta: { changes: 7 } }; },
        };
        return stmt;
      },
    } as unknown as D1Database;
    return { db, calls };
  }

  it('deletes at most 2000 rows older than 24h in one statement', async () => {
    const { db, calls } = capture();
    const env = createMockEnv({});
    const deleted = await pruneRateLimitLogs(db, env, 1_000_000);
    expect(deleted).toBe(7);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/^DELETE FROM rate_limit_logs/);
    expect(calls[0].params).toEqual([1_000_000 - 86400, RATE_LIMIT_PRUNE_BATCH]);
    expect(RATE_LIMIT_PRUNE_BATCH).toBe(2000);
  });

  it('keeps rows longer when a configured window exceeds 24h', async () => {
    const { db, calls } = capture();
    const env = createMockEnv({ PUBLIC_RATE_LIMIT_WINDOW_SECONDS: '172800' });
    await pruneRateLimitLogs(db, env, 1_000_000);
    expect(calls[0].params[0]).toBe(1_000_000 - 172800);
  });

  it('ignores an unparseable window setting', async () => {
    const { db, calls } = capture();
    const env = createMockEnv({ INTERNAL_RATE_LIMIT_WINDOW_SECONDS: 'abc' });
    await pruneRateLimitLogs(db, env, 1_000_000);
    expect(calls[0].params[0]).toBe(1_000_000 - 86400);
  });
});
