import { describe, it, expect, beforeEach } from 'vitest';
import { route } from '../src/router';
import { MemoryRateLimiter, MEMORY_RATE_LIMIT_MAX_KEYS, publicReadLimiter } from '../src/utils/memory-rate-limiter';
import { checkPublicRateLimit, checkPublicReadRateLimit } from '../src/utils/rate-limiter';
import { RateLimitError } from '../src/utils/errors';
import { createMockEnv, createMockKVNamespace, TEST_SECRET } from './setup';
import { buildSignedRequest } from '../src/utils/hmac';

/** D1 stand-in that records every prepared statement; rate-limit reads return a count of 1. */
function recordingDb() {
  const sqls: string[] = [];
  const db = {
    prepare(sql: string) {
      sqls.push(sql);
      const stmt = {
        bind() { return stmt; },
        async first() { return sql.includes('rate_limit_logs') ? { request_count: 1 } : null; },
        async run() { return { success: true, meta: {} }; },
        async all() { return { results: [] }; },
      };
      return stmt;
    },
  };
  return { db: db as unknown as D1Database, sqls, limiterSqls: () => sqls.filter((s) => s.includes('rate_limit_logs')) };
}

/** Any touch of D1 or KV throws, to prove the limiter makes zero storage calls. */
function throwingStorage() {
  const boom = () => { throw new Error('storage must not be used by the in-memory limiter'); };
  return { DB: new Proxy({}, { get: boom }) as unknown as D1Database, CACHE: new Proxy({}, { get: boom }) as unknown as KVNamespace };
}

const req = (ip: string, path = '/api/v1/sources') =>
  new Request(`http://localhost${path}`, { headers: { 'CF-Connecting-IP': ip } });

/** Signed like a real caller (feed and per-user routes authenticate before the limiter runs). */
let nonce = 0;
const signed = (method: string, path: string, ip: string) =>
  buildSignedRequest(
    new Request(`http://localhost${path}`, { method, headers: { 'CF-Connecting-IP': ip, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined }),
    TEST_SECRET, `memrl-nonce-${++nonce}`, Math.floor(Date.now() / 1000)
  );

beforeEach(() => publicReadLimiter.clear());

describe('MemoryRateLimiter', () => {
  it('rejects a flood from one key once the limit is reached and leaves other keys alone', () => {
    const l = new MemoryRateLimiter();
    const t = 1_000_000_000_000;
    const results = Array.from({ length: 150 }, () => l.check('a|/x', 60, 100, t));
    expect(results.filter((r) => r.allowed)).toHaveLength(100);
    expect(results[99].allowed).toBe(true);
    expect(results[100].allowed).toBe(false);
    expect(results[0].remaining).toBe(99);
    expect(results[99].remaining).toBe(0);
    expect(l.check('b|/x', 60, 100, t).allowed).toBe(true);
    expect(l.check('a|/x', 60, 100, t).allowed).toBe(false);
  });

  it('slides: previous-window traffic counts proportionally and fully expires after two windows', () => {
    const l = new MemoryRateLimiter();
    const w0 = Math.floor(1_000_000_000_000 / 60000) * 60000;
    for (let i = 0; i < 10; i++) expect(l.check('k', 60, 10, w0).allowed).toBe(true);
    expect(l.check('k', 60, 10, w0 + 1000).allowed).toBe(false);
    // Start of the next window: previous window still counts in full.
    expect(l.check('k', 60, 10, w0 + 60_000).allowed).toBe(false);
    // Halfway through it: half of the previous window's 10 requests still count -> 5 more fit.
    const mid = w0 + 90_000;
    const mids = Array.from({ length: 8 }, () => l.check('k', 60, 10, mid).allowed);
    expect(mids.filter(Boolean)).toHaveLength(5);
    // Two windows later nothing remains.
    expect(l.check('k', 60, 10, w0 + 180_000).allowed).toBe(true);
  });

  it('reports resetAt and retryAfter from the current window', () => {
    const l = new MemoryRateLimiter();
    const w0 = Math.floor(1_000_000_000_000 / 60000) * 60000;
    l.check('k', 60, 1, w0 + 10_000);
    const r = l.check('k', 60, 1, w0 + 20_000);
    expect(r.allowed).toBe(false);
    expect(r.resetAt).toBe((w0 + 60_000) / 1000);
    expect(r.retryAfter).toBe(40);
  });

  it('stays bounded and evicts the oldest key first', () => {
    const l = new MemoryRateLimiter(50);
    const t = 1_000_000_000_000;
    for (let i = 0; i < 5; i++) l.check('oldest', 60, 5, t); // exhausted
    expect(l.check('oldest', 60, 5, t).allowed).toBe(false);
    for (let i = 0; i < 200; i++) l.check(`ip-${i}`, 60, 5, t);
    expect(l.size).toBe(50);
    // 'oldest' was evicted, so its state restarted from zero.
    expect(l.check('oldest', 60, 5, t).allowed).toBe(true);
  });

  it('keeps a key that keeps sending requests, even while it is being rejected', () => {
    const l = new MemoryRateLimiter(50);
    const t = 1_000_000_000_000;
    for (let i = 0; i < 5; i++) l.check('flooder', 60, 5, t);
    for (let i = 0; i < 200; i++) {
      l.check(`ip-${i}`, 60, 5, t);
      expect(l.check('flooder', 60, 5, t).allowed).toBe(false);
    }
    expect(l.size).toBe(50);
  });

  it('the shared limiter is capped at 5,000 keys', () => {
    expect(MEMORY_RATE_LIMIT_MAX_KEYS).toBe(5000);
    for (let i = 0; i < 5200; i++) publicReadLimiter.check(`ip-${i}`, 60, 100);
    expect(publicReadLimiter.size).toBe(5000);
  });
});

describe('checkPublicReadRateLimit', () => {
  it('makes zero D1 and zero KV calls', () => {
    const env = createMockEnv(throwingStorage());
    const r = checkPublicReadRateLimit(req('198.51.100.1'), '/api/v1/feed', env);
    expect(r).toMatchObject({ allowed: true, limit: 100, remaining: 99 });
  });

  it('uses the configured public limits and throws RateLimitError (429) on a flood', () => {
    const env = createMockEnv({ ...throwingStorage(), PUBLIC_RATE_LIMIT_MAX_REQUESTS: '5', PUBLIC_RATE_LIMIT_WINDOW_SECONDS: '60' });
    for (let i = 0; i < 5; i++) checkPublicReadRateLimit(req('198.51.100.2'), '/api/v1/feed', env);
    expect(() => checkPublicReadRateLimit(req('198.51.100.2'), '/api/v1/feed', env)).toThrow(RateLimitError);
    // same client key as the D1 limiter: IP + endpoint, so another endpoint or IP has its own budget
    expect(checkPublicReadRateLimit(req('198.51.100.2'), '/api/v1/sources', env).allowed).toBe(true);
    expect(checkPublicReadRateLimit(req('198.51.100.3'), '/api/v1/feed', env).allowed).toBe(true);
  });

  it('falls back to the defaults when the settings are not valid numbers', () => {
    const env = createMockEnv({ ...throwingStorage(), PUBLIC_RATE_LIMIT_MAX_REQUESTS: 'abc', PUBLIC_RATE_LIMIT_WINDOW_SECONDS: '0' });
    expect(checkPublicReadRateLimit(req('198.51.100.4'), '/api/v1/feed', env).limit).toBe(100);
  });
});

describe('router', () => {
  const GET_ROUTES = ['/api/v1/health', '/api/v1/feed', '/api/v1/events', '/api/v1/events/abc123', '/api/v1/articles/1', '/api/v1/topics', '/api/v1/sources'];

  it.each(GET_ROUTES)('GET %s makes no rate-limit D1 statement', async (path) => {
    const { db, limiterSqls } = recordingDb();
    const env = createMockEnv({ DB: db, CACHE: createMockKVNamespace() });
    const res = await route(await signed('GET', path, '192.0.2.10'), env);
    expect(res.status).not.toBe(429);
    // the in-memory limiter was reached (one key), and nothing was written to rate_limit_logs
    expect(publicReadLimiter.size).toBe(1);
    expect(limiterSqls()).toEqual([]);
    if (res.status === 200) expect(res.headers.get('X-RateLimit-Remaining')).toBe('99');
  });

  it('a flood on a public GET route is still rejected with 429 and Retry-After, with no D1 limiter call', async () => {
    const { db, limiterSqls } = recordingDb();
    const env = createMockEnv({ DB: db, CACHE: createMockKVNamespace(), PUBLIC_RATE_LIMIT_MAX_REQUESTS: '10' });
    const statuses: number[] = [];
    for (let i = 0; i < 15; i++) statuses.push((await route(await signed('GET', '/api/v1/sources', '192.0.2.11'), env)).status);
    expect(statuses.slice(0, 10).every((s) => s !== 429)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429, 429, 429, 429]);
    expect(limiterSqls()).toEqual([]);
    // another client is unaffected
    expect((await route(req('192.0.2.12', '/api/v1/sources'), env)).status).not.toBe(429);
  });

  it('health still answers when D1 is unusable (limiter does not touch it)', async () => {
    const env = createMockEnv({ ...throwingStorage() });
    const res = await route(req('192.0.2.13', '/api/v1/health'), env);
    expect(res.status).not.toBe(429);
    expect(res.headers.get('X-RateLimit-Limit')).toBe('100');
  });

  it.each([
    ['POST', '/api/v1/hide'],
    ['POST', '/api/v1/preferences'],
    ['GET', '/api/v1/preferences'],
  ])('%s %s keeps the D1-backed limiter', async (method, path) => {
    const { db, limiterSqls } = recordingDb();
    const env = createMockEnv({ DB: db, CACHE: createMockKVNamespace() });
    await route(await signed(method, path, '192.0.2.14'), env);
    const sqls = limiterSqls();
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toContain('INSERT INTO rate_limit_logs');
  });

  it('checkPublicRateLimit (D1) is unchanged: one upsert statement per call', async () => {
    const { db, limiterSqls } = recordingDb();
    const env = createMockEnv({ DB: db });
    await checkPublicRateLimit(req('192.0.2.15'), '/api/v1/hide', env);
    expect(limiterSqls()).toHaveLength(1);
  });
});
