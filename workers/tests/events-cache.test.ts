import { describe, it, expect, vi, afterEach } from 'vitest';
import { route } from '../src/router';
import { pruneRateLimitLogs, RATE_LIMIT_PRUNE_BATCH } from '../src/utils/rate-limiter';
import { createMockEnv, createMockKVNamespace, TEST_SECRET } from './setup';
import { buildSignedRequest } from '../src/utils/hmac';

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

  it('serves the default shape from KV after one D1 batch, writing KV once with a 600s TTL', async () => {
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
    expect(putSpy.mock.calls[0][2]).toEqual({ expirationTtl: 600 });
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
    expect(Object.keys(stored).sort()).toEqual(['items', 'summary']);
    expect(JSON.stringify(stored)).not.toMatch(/203\.0\.113\.9|user|nonce|signature|cookie/i);
  });

  it('treats sort=priority as the default shape', async () => {
    const { db, state } = makeDb();
    const env = createMockEnv({ DB: db, CACHE: createMockKVNamespace() });
    await get('/api/v1/events', env);
    await get('/api/v1/events?sort=priority', env);
    expect(state.eventQueries).toBe(1);
  });

  it('does not cache other query shapes: no KV read or write, D1 every time', async () => {
    const { db, state } = makeDb();
    const cache = createMockKVNamespace();
    const getSpy = vi.spyOn(cache, 'get');
    const putSpy = vi.spyOn(cache, 'put');
    const env = createMockEnv({ DB: db, CACHE: cache });
    for (const q of ['?sort=recent', '?freshness=active', '?severity=high', '?min_articles=2']) {
      await get(`/api/v1/events${q}`, env);
      await get(`/api/v1/events${q}`, env);
    }
    expect(state.eventQueries).toBe(8);
    expect(getSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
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
