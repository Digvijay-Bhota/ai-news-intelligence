import { describe, it, expect, vi, afterEach } from 'vitest';
import { route } from '../src/router';
import { createMockEnv, createMockKVNamespace, TEST_SECRET } from './setup';
import { buildSignedRequest } from '../src/utils/hmac';

interface Insert { sql: string; params: unknown[] }

/** Minimal D1 stand-in: counts rate-limit hits per key and records every other statement. */
function makeDb() {
  const counts = new Map<string, number>();
  const inserts: Insert[] = [];
  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...p: unknown[]) { params = p; return stmt; },
        async first() {
          if (sql.includes('rate_limit_logs')) {
            const key = params.join('|');
            const n = (counts.get(key) ?? 0) + 1;
            counts.set(key, n);
            return { request_count: n };
          }
          return null;
        },
        async run() { inserts.push({ sql, params }); return { success: true, meta: {} }; },
        async all() { return { results: [] }; },
      };
      return stmt;
    },
  };
  return { db: db as unknown as D1Database, inserts, counts };
}

function setup() {
  const { db, inserts, counts } = makeDb();
  const env = createMockEnv({ DB: db, CACHE: createMockKVNamespace() });
  return { env, inserts, counts };
}

let nonce = 0;
async function post(body: unknown, opts: { ip?: string; raw?: string; unsigned?: boolean } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'CF-Connecting-IP': opts.ip ?? '203.0.113.7' };
  const req = new Request('http://localhost/api/v1/suggestions', {
    method: 'POST',
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
  if (opts.unsigned) return req;
  const ts = Math.floor(Date.now() / 1000);
  return buildSignedRequest(req, TEST_SECRET, `sugg-nonce-${++nonce}`, ts);
}

const suggestionInserts = (inserts: Insert[]) => inserts.filter((i) => i.sql.includes('INSERT INTO suggestions'));

describe('POST /api/v1/suggestions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stores a valid suggestion with message and kind only', async () => {
    const { env, inserts } = setup();
    const res = await route(await post({ message: 'Please add dark mode', kind: 'idea' }), env);
    expect(res.status).toBe(201);
    expect((await res.json() as any).data).toEqual({ received: true });
    const rows = suggestionInserts(inserts);
    expect(rows).toHaveLength(1);
    expect(rows[0].sql).toMatch(/INSERT INTO suggestions \(message, kind\) VALUES/);
    expect(rows[0].params).toEqual(['Please add dark mode', 'idea']);
  });

  it('never binds an IP, user id or token to the insert', async () => {
    const { env, inserts } = setup();
    await route(await post({ message: 'Something is broken here', kind: 'bug', user_id: 'user-42' }, { ip: '198.51.100.9' }), env);
    const [row] = suggestionInserts(inserts);
    expect(row.params).toHaveLength(2);
    expect(JSON.stringify(row.params)).not.toContain('198.51.100.9');
    expect(JSON.stringify(row.params)).not.toContain('user-42');
  });

  it('trims, strips tags and decodes entities before the length check', async () => {
    const { env, inserts } = setup();
    const res = await route(await post({ message: '   <b>Love</b> the <script>alert(1)</script>new layout &amp; colours  ', kind: 'other' }), env);
    expect(res.status).toBe(201);
    expect(suggestionInserts(inserts)[0].params[0]).toBe('Love the new layout & colours');
  });

  it('defaults kind to other when omitted', async () => {
    const { env, inserts } = setup();
    const res = await route(await post({ message: 'No kind given' }), env);
    expect(res.status).toBe(201);
    expect(suggestionInserts(inserts)[0].params[1]).toBe('other');
  });

  it('accepts exactly 5 and exactly 500 characters', async () => {
    const { env } = setup();
    expect((await route(await post({ message: 'abcde', kind: 'idea' }), env)).status).toBe(201);
    expect((await route(await post({ message: 'a'.repeat(500), kind: 'idea' }), env)).status).toBe(201);
  });

  it.each([
    ['too short', { message: 'abcd', kind: 'idea' }],
    ['too short after trim', { message: '   ab   ', kind: 'idea' }],
    ['only tags', { message: '<b></b><i> </i>', kind: 'idea' }],
    ['too long', { message: 'a'.repeat(501), kind: 'idea' }],
    ['missing message', { kind: 'idea' }],
    ['non-string message', { message: 12345678, kind: 'idea' }],
    ['unknown kind', { message: 'A fine message', kind: 'complaint' }],
    ['null kind', { message: 'A fine message', kind: null }],
    ['non-string kind', { message: 'A fine message', kind: 7 }],
    ['array body', ['A fine message']],
  ])('returns 400 and writes nothing: %s', async (_name, body) => {
    const { env, inserts } = setup();
    const res = await route(await post(body), env);
    expect(res.status).toBe(400);
    expect(suggestionInserts(inserts)).toHaveLength(0);
  });

  it('returns 400 for a body that is not JSON', async () => {
    const { env, inserts } = setup();
    const res = await route(await post(null, { raw: '{not json' }), env);
    expect(res.status).toBe(400);
    expect(suggestionInserts(inserts)).toHaveLength(0);
  });

  it('rejects an unsigned request', async () => {
    const { env, inserts } = setup();
    const res = await route(await post({ message: 'Unsigned message', kind: 'idea' }, { unsigned: true }), env);
    expect(res.status).toBe(401);
    expect(suggestionInserts(inserts)).toHaveLength(0);
  });

  it('allows 3 per hour per client, then 429; another client is unaffected', async () => {
    const { env, inserts } = setup();
    for (let i = 0; i < 3; i++) {
      const res = await route(await post({ message: `Suggestion number ${i}`, kind: 'idea' }), env);
      expect(res.status).toBe(201);
      expect(res.headers.get('X-RateLimit-Limit')).toBe('3');
    }
    const blocked = await route(await post({ message: 'One too many', kind: 'idea' }), env);
    expect(blocked.status).toBe(429);
    expect(suggestionInserts(inserts)).toHaveLength(3);

    const other = await route(await post({ message: 'Different client', kind: 'idea' }, { ip: '203.0.113.99' }), env);
    expect(other.status).toBe(201);
  });

  it('uses a one-hour window for the limit', async () => {
    const { env, counts } = setup();
    await route(await post({ message: 'Window check', kind: 'idea' }), env);
    const [key] = [...counts.keys()];
    const [ip, endpoint, windowStart] = key.split('|');
    expect(ip).toBe('203.0.113.7');
    expect(endpoint).toBe('/api/v1/suggestions');
    expect(Number(windowStart) % 3600).toBe(0);
  });

  it('never logs the message text', async () => {
    const { env } = setup();
    const secret = 'zq-unique-suggestion-text-91';
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    await route(await post({ message: secret, kind: 'idea' }), env); // 201
    await route(await post({ message: secret + 'x'.repeat(500), kind: 'idea' }), env); // 400
    await route(await post({ message: secret, kind: 'nope' }), env); // 400
    await route(await post({ message: secret, kind: 'idea' }), env); // 201
    await route(await post({ message: secret, kind: 'idea' }), env); // 429
    const logged = spies.flatMap((s) => s.mock.calls).map((c) => c.map((a) => (a instanceof Error ? a.message + a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')).join('\n');
    expect(logged).not.toContain(secret);
  });
});
