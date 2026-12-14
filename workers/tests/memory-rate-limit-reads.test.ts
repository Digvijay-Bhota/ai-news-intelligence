/// <reference types="vite/client" />
/**
 * Read-only GET routes (per-user and community) are rate limited in isolate memory,
 * so they write nothing to rate_limit_logs. State-changing routes keep the D1 limiter.
 * Runs against an isolated local D1 (Miniflare) with the real schema, so the assertions
 * count real rate_limit_logs rows. See pipeline-e2e.test.ts for why
 * `cloudflare:test-internal` is imported.
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-e2e.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { route } from '../src/router';
import { generateHmac } from '../src/utils/hmac';
import { publicReadLimiter, MEMORY_RATE_LIMIT_MAX_KEYS } from '../src/utils/memory-rate-limiter';
import { createMockEnv } from './setup';
import type { Env } from '../src/types';

const bindings = workerEnv as unknown as { DB: D1Database; CACHE: KVNamespace };
const DB = bindings.DB;
const EVENT_HASH = 'reads-limit-event';
const AUTHOR = 'author-0000000000000000000002';
const IP = '203.0.113.20';
const OTHER_IP = '203.0.113.21';

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

let env: Env;
let seq = 0;

/** Signed request from a visitor id and client IP, as the frontend BFF sends it. */
async function call(method: string, path: string, ip: string, userId = 'reader-1', body?: unknown): Promise<Response> {
  const text = body === undefined ? '' : JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const nonce = `rl-reads-${ts}-${++seq}`;
  const signature = await generateHmac({ method, path, timestamp: ts, nonce, body: text, userId }, env.HMAC_SECRET);
  return route(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...(text ? { 'Content-Type': 'application/json' } : {}),
        'X-HMAC-Signature': signature,
        'X-Nonce': nonce,
        'X-Timestamp': String(ts),
        'X-Authenticated-User-Id': userId,
        'CF-Connecting-IP': ip,
      },
      body: text || undefined,
    }),
    env
  );
}

const limiterRows = () =>
  DB.prepare('SELECT endpoint, request_count FROM rate_limit_logs ORDER BY id').all<{ endpoint: string; request_count: number }>()
    .then((r) => r.results);

/** [request path, route template the limiter keys on] for every GET moved to the memory limiter. */
const MOVED_GETS: Array<[string, string]> = [
  ['/api/v1/feed/for-you', '/api/v1/feed/for-you'],
  ['/api/v1/feed/since-last-seen', '/api/v1/feed/since-last-seen'],
  ['/api/v1/preferences', '/api/v1/preferences'],
  ['/api/v1/saved', '/api/v1/saved'],
  ['/api/v1/follows', '/api/v1/follows'],
  ['/api/v1/community/profile', '/api/v1/community/profile'],
  ['/api/v1/community/me/interactions', '/api/v1/community/me/interactions'],
  [`/api/v1/events/${EVENT_HASH}/community`, '/api/v1/events/:hash/community'],
  [`/api/v1/events/${EVENT_HASH}/community/intelligence`, '/api/v1/events/:hash/community/intelligence'],
  ['/api/v1/community/posts/p0/replies', '/api/v1/community/posts/:postId/replies'],
];

describe('read GETs use the in-memory limiter (local D1)', () => {
  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('DELETE FROM rate_limit_logs').run();
    await DB.prepare("INSERT OR IGNORE INTO users (id, created_at, last_active_at, acknowledged_through) VALUES (?1, 1760000000, 1760000000, 1760000000)")
      .bind(AUTHOR).run();
    await DB.prepare("INSERT OR IGNORE INTO events (id, event_hash, title, severity, started_at) VALUES (1, ?1, 'Reads limit event', 'medium', 1760000000)")
      .bind(EVENT_HASH).run();
    await DB.prepare("INSERT OR IGNORE INTO community_posts (id, event_id, user_id, body, status) VALUES ('p0', 1, ?1, 'Seed post', 'active')")
      .bind(AUTHOR).run();
    publicReadLimiter.clear();
    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  it.each(MOVED_GETS)('GET %s writes 0 rate_limit_logs rows and is counted in memory', async (path) => {
    const res = await call('GET', path, IP);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-RateLimit-Limit')).toBe('100');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('99');
    expect(await limiterRows()).toEqual([]);
    expect(publicReadLimiter.size).toBe(1);
  });

  it.each(MOVED_GETS)('GET %s still returns 429 past the limit, with 0 rate_limit_logs rows', async (path) => {
    env = createMockEnv({ DB, CACHE: bindings.CACHE, PUBLIC_RATE_LIMIT_MAX_REQUESTS: '3', PUBLIC_RATE_LIMIT_WINDOW_SECONDS: '60' });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await call('GET', path, IP)).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);

    // Same 429 as before: RateLimitError message with the wait, JSON error body, no Retry-After header
    // (the router adds that header only for community write limits).
    const blocked = await call('GET', path, IP);
    expect(blocked.status).toBe(429);
    const body = await blocked.json() as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/^Rate limit exceeded\. Retry after \d+s\.$/);
    expect(blocked.headers.get('Retry-After')).toBeNull();

    // Keyed by client IP + route: another client, and another route for the same client, are unaffected.
    expect((await call('GET', path, OTHER_IP)).status).toBe(200);
    const otherRoute = MOVED_GETS.find(([p]) => p !== path)![0];
    expect((await call('GET', otherRoute, IP)).status).toBe(200);

    expect(await limiterRows()).toEqual([]);
  });

  it.each([
    ['POST', '/api/v1/hide', '/api/v1/hide', { event_id: 1 }],
    ['POST', '/api/v1/preferences', '/api/v1/preferences', {}],
    ['POST', '/api/v1/saved', '/api/v1/saved', {}],
    ['POST', '/api/v1/follows', '/api/v1/follows', {}],
    ['DELETE', '/api/v1/follows', '/api/v1/follows', {}],
    ['PATCH', '/api/v1/community/profile', '/api/v1/community/profile', {}],
    ['PATCH', '/api/v1/community/posts/p0', '/api/v1/community/posts/:postId', { body: 'edited' }],
  ])('%s %s keeps the D1 limiter and writes one rate_limit_logs row', async (method, path, template, body) => {
    await call(method, path, IP, AUTHOR, body);
    expect(await limiterRows()).toEqual([{ endpoint: template, request_count: 1 }]);
    expect(publicReadLimiter.size).toBe(0);
  });

  it('community writes keep their own D1 limit (not touched by this change)', async () => {
    const res = await call('POST', `/api/v1/events/${EVENT_HASH}/community`, IP, 'writer-1', { body: 'hello' });
    expect(res.status).toBe(201);
    const rows = await limiterRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].endpoint).toContain('community');
    expect(publicReadLimiter.size).toBe(0);
  });

  it('a D1 write route is still rejected by the D1 limiter past the limit', async () => {
    env = createMockEnv({ DB, CACHE: bindings.CACHE, PUBLIC_RATE_LIMIT_MAX_REQUESTS: '2', PUBLIC_RATE_LIMIT_WINDOW_SECONDS: '60' });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await call('POST', '/api/v1/hide', IP, AUTHOR, { event_id: 1 })).status);
    expect(statuses.slice(2)).toEqual([429, 429]);
    expect(await limiterRows()).toEqual([{ endpoint: '/api/v1/hide', request_count: 4 }]);
  });
});

describe('key map cap: one client cannot exhaust it', () => {
  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('DELETE FROM rate_limit_logs').run();
    publicReadLimiter.clear();
    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  it('one IP holds at most one key per route, however the URL, query or visitor id varies', async () => {
    // 20 requests per moved route, each with a different hash / post id / query string / visitor id.
    for (let i = 0; i < 20; i++) {
      for (const [path] of MOVED_GETS) {
        const varied = path
          .replace(EVENT_HASH, `hash-${i}`)
          .replace('/posts/p0/', `/posts/post-${i}/`);
        await call('GET', `${varied}?x=${i}`, IP, `visitor-${i}`);
      }
    }
    expect(publicReadLimiter.size).toBe(MOVED_GETS.length);
    expect(publicReadLimiter.size).toBeLessThan(MEMORY_RATE_LIMIT_MAX_KEYS);
  });

  it('a heavy single client does not evict another client\'s counter', async () => {
    env = createMockEnv({ DB, CACHE: bindings.CACHE, PUBLIC_RATE_LIMIT_MAX_REQUESTS: '3', PUBLIC_RATE_LIMIT_WINDOW_SECONDS: '60' });
    const target = '/api/v1/follows';
    expect((await call('GET', target, OTHER_IP)).status).toBe(200);
    expect((await call('GET', target, OTHER_IP)).status).toBe(200);

    // The flooder varies everything it controls; it still ends up with a handful of keys.
    for (let i = 0; i < 150; i++) {
      const [path] = MOVED_GETS[i % MOVED_GETS.length];
      await call('GET', `${path}?cb=${i}`, IP, `visitor-${i}`);
    }
    expect(publicReadLimiter.size).toBeLessThanOrEqual(MOVED_GETS.length + 1);

    // The other client's count survived: 3rd request allowed, 4th rejected.
    expect((await call('GET', target, OTHER_IP)).status).toBe(200);
    expect((await call('GET', target, OTHER_IP)).status).toBe(429);
  });
});
