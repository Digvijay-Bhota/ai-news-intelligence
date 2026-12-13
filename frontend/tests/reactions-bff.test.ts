import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { env } from 'cloudflare:workers';
import { generateHmac } from '../src/utils/hmac';

const COOKIE = 'ai_news_user_id';
const store = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  set: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (store.jar.has(name) ? { name, value: store.jar.get(name)! } : undefined),
    set: (...args: unknown[]) => store.set(...args),
  }),
}));

vi.mock('cloudflare:workers', () => ({
  env: { HMAC_SECRET: undefined, BACKEND_API: undefined },
}));

import * as reactionsRoute from '../src/app/api/reactions/route';
import * as countsRoute from '../src/app/api/reactions/counts/route';
import * as mineRoute from '../src/app/api/reactions/mine/route';

type MockedEnv = { HMAC_SECRET: string | undefined; BACKEND_API: { fetch: Mock } | undefined };
const testEnv = env as unknown as MockedEnv;

function makeJsonReq(method: 'PUT' | 'DELETE', rawBody: string, headers: Record<string, string> = {}) {
  const req = new Request('http://localhost/api/reactions', {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: rawBody,
  });
  return Object.assign(req, { nextUrl: new URL('http://localhost/api/reactions') }) as unknown as NextRequest;
}

function makeGetReq(path: string, query: string, headers: Record<string, string> = {}) {
  const full = `http://localhost${path}${query}`;
  const req = new Request(full, { method: 'GET', headers });
  return Object.assign(req, { nextUrl: new URL(full) }) as unknown as NextRequest;
}

describe('Reactions BFF proxy routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.jar.clear();
    testEnv.HMAC_SECRET = 'test-secret';
    testEnv.BACKEND_API = { fetch: vi.fn() };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports the exact HTTP methods per route', () => {
    expect(typeof reactionsRoute.PUT).toBe('function');
    expect(typeof reactionsRoute.DELETE).toBe('function');
    expect('GET' in reactionsRoute).toBe(false);
    expect('POST' in reactionsRoute).toBe(false);

    expect(typeof countsRoute.GET).toBe('function');
    expect('POST' in countsRoute).toBe(false);
    expect('PUT' in countsRoute).toBe(false);

    expect(typeof mineRoute.GET).toBe('function');
    expect('POST' in mineRoute).toBe(false);
    expect('PUT' in mineRoute).toBe(false);
  });

  it('returns 500 when HMAC_SECRET or BACKEND_API is missing', async () => {
    testEnv.HMAC_SECRET = undefined;
    expect((await countsRoute.GET(makeGetReq('/api/reactions/counts', '?targets=story:e1'))).status).toBe(500);
    testEnv.HMAC_SECRET = 'test-secret';
    testEnv.BACKEND_API = undefined;
    expect((await reactionsRoute.PUT(makeJsonReq('PUT', '{"target_type":"story","target_id":"e1","reaction":"insightful"}'))).status).toBe(500);
  });

  it('rejects invalid JSON, non-object bodies, and bad targets with 400 before calling backend', async () => {
    const mockFetch = testEnv.BACKEND_API!.fetch;
    expect((await reactionsRoute.PUT(makeJsonReq('PUT', '{bad json'))).status).toBe(400);
    expect((await reactionsRoute.DELETE(makeJsonReq('DELETE', '[]'))).status).toBe(400);
    expect((await countsRoute.GET(makeGetReq('/api/reactions/counts', ''))).status).toBe(400);
    expect((await countsRoute.GET(makeGetReq('/api/reactions/counts', '?targets=story:ok&targets=story:dup'))).status).toBe(400);
    expect((await mineRoute.GET(makeGetReq('/api/reactions/mine', '?targets=bogus:e1'))).status).toBe(400);

    const tooManyMine = Array.from({ length: 51 }, (_, i) => `story:s${i}`).join(',');
    expect((await mineRoute.GET(makeGetReq('/api/reactions/mine', `?targets=${tooManyMine}`))).status).toBe(400);
    const tooManyCounts = Array.from({ length: 101 }, (_, i) => `story:s${i}`).join(',');
    expect((await countsRoute.GET(makeGetReq('/api/reactions/counts', `?targets=${tooManyCounts}`))).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('GET /counts reads cookie if present, never mints one, preserves public Cache-Control, and signs cleanly', async () => {
    const payload = { success: true, data: { counts: { 'story:e1': { insightful: 2, important: 0, watching: 0, skeptical: 0 } }, generated_at: 1800000000 } };
    testEnv.BACKEND_API!.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json', 'X-RateLimit-Remaining': '99' } }),
    );

    const resAnon = await countsRoute.GET(makeGetReq('/api/reactions/counts', '?targets=story:e1', { 'cf-connecting-ip': '203.0.113.5' }));
    expect(resAnon.status).toBe(200);
    expect(resAnon.headers.get('Cache-Control')).toBe('public, s-maxage=60');
    expect(resAnon.headers.get('X-RateLimit-Remaining')).toBe('99');
    expect(store.set).not.toHaveBeenCalled();
    expect(await resAnon.json()).toEqual(payload);
    const reqAnon = testEnv.BACKEND_API!.fetch.mock.calls[0][0] as Request;
    expect(reqAnon.headers.get('X-Authenticated-User-Id')).toBeNull();
    expect(reqAnon.headers.get('cf-connecting-ip')).toBe('203.0.113.5');
    const sigAnon = await generateHmac(
      { method: 'GET', path: '/api/v1/reactions/counts?targets=story%3Ae1', timestamp: Number(reqAnon.headers.get('X-Timestamp')), nonce: reqAnon.headers.get('X-Nonce')!, body: '' },
      'test-secret',
    );
    expect(reqAnon.headers.get('X-HMAC-Signature')).toBe(sigAnon);

    store.jar.set(COOKIE, 'visitor-cookie-1');
    testEnv.BACKEND_API!.fetch.mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }));
    await countsRoute.GET(makeGetReq('/api/reactions/counts', '?targets=story:e1'));
    expect(store.set).not.toHaveBeenCalled();
    const reqCookie = testEnv.BACKEND_API!.fetch.mock.calls[1][0] as Request;
    expect(reqCookie.headers.get('X-Authenticated-User-Id')).toBe('visitor-cookie-1');
  });

  it('GET /mine never mints a cookie when absent, and signs with visitor id when present', async () => {
    const resAnon = await mineRoute.GET(makeGetReq('/api/reactions/mine', '?targets=story:e1'));
    expect(resAnon.status).toBe(200);
    expect(resAnon.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await resAnon.json()).toEqual({ success: true, data: { reactions: {} } });
    expect(store.set).not.toHaveBeenCalled();
    expect(testEnv.BACKEND_API!.fetch).not.toHaveBeenCalled();

    store.jar.set(COOKIE, 'visitor-cookie-2');
    testEnv.BACKEND_API!.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { reactions: { 'story:e1': 'watching' } } }), { status: 200 }),
    );
    const resCookie = await mineRoute.GET(makeGetReq('/api/reactions/mine', '?targets=story:e1'));
    expect(resCookie.status).toBe(200);
    expect(store.set).not.toHaveBeenCalled();
    const sentReq = testEnv.BACKEND_API!.fetch.mock.calls[0][0] as Request;
    expect(sentReq.headers.get('X-Authenticated-User-Id')).toBe('visitor-cookie-2');
    const expectedSig = await generateHmac(
      {
        method: 'GET',
        path: '/api/v1/reactions/mine?targets=story%3Ae1',
        timestamp: Number(sentReq.headers.get('X-Timestamp')),
        nonce: sentReq.headers.get('X-Nonce')!,
        body: '',
        userId: 'visitor-cookie-2',
      },
      'test-secret',
    );
    expect(sentReq.headers.get('X-HMAC-Signature')).toBe(expectedSig);
  });

  it('PUT and DELETE mint cookie when missing, strip unknown fields, sign payload, and return private no-store', async () => {
    testEnv.BACKEND_API!.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { target_type: 'story', target_id: 'e1', reaction: 'insightful' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { target_type: 'story', target_id: 'e1', reaction: null } }), { status: 200 }));

    const resPut = await reactionsRoute.PUT(
      makeJsonReq('PUT', JSON.stringify({ target_type: 'story', target_id: 'e1', reaction: 'insightful', extra: 'drop' })),
    );
    expect(resPut.status).toBe(200);
    expect(resPut.headers.get('Cache-Control')).toBe('private, no-store');
    expect(store.set).toHaveBeenCalledTimes(1);
    const [cookieName, mintedId, opts] = store.set.mock.calls[0];
    expect(cookieName).toBe(COOKIE);
    expect(opts).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/', maxAge: 31536000 });

    const putReq = testEnv.BACKEND_API!.fetch.mock.calls[0][0] as Request;
    expect(putReq.headers.get('X-Authenticated-User-Id')).toBe(mintedId);
    expect(JSON.parse(await putReq.text())).toEqual({ target_type: 'story', target_id: 'e1', reaction: 'insightful' });

    store.jar.set(COOKIE, mintedId);
    const resDel = await reactionsRoute.DELETE(
      makeJsonReq('DELETE', JSON.stringify({ target_type: 'story', target_id: 'e1', reaction: 'ignore-me' })),
    );
    expect(resDel.status).toBe(200);
    expect(store.set).toHaveBeenCalledTimes(1);
    const delReq = testEnv.BACKEND_API!.fetch.mock.calls[1][0] as Request;
    expect(JSON.parse(await delReq.text())).toEqual({ target_type: 'story', target_id: 'e1' });
  });

  it('passes through only 400 and 429 with fixed messages, maps all others and network failures to 502, and never logs bodies', async () => {
    const secretText = 'zq-private-reaction-body-913';
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));

    testEnv.BACKEND_API!.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: `leaked-400-${secretText}` }), { status: 400 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: `leaked-429-${secretText}` }), {
          status: 429,
          headers: { 'Retry-After': '120', 'X-RateLimit-Remaining': '0' },
        }),
      );

    const res400 = await reactionsRoute.PUT(makeJsonReq('PUT', JSON.stringify({ target_type: 'story', target_id: 'e1', reaction: secretText })));
    expect(res400.status).toBe(400);
    const body400 = (await res400.json()) as { error: string };
    expect(body400).toEqual({ error: 'Please check your reaction and try again.' });
    expect(JSON.stringify(body400)).not.toContain(secretText);

    const res429 = await reactionsRoute.DELETE(makeJsonReq('DELETE', JSON.stringify({ target_type: 'story', target_id: 'e1' })));
    expect(res429.status).toBe(429);
    expect(res429.headers.get('Retry-After')).toBe('120');
    expect(res429.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(await res429.json()).toEqual({ error: 'Too many reactions right now. Please try again later.' });

    for (const status of [401, 403, 404, 500, 503]) {
      testEnv.BACKEND_API!.fetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: `leaked-${status}-${secretText}` }), { status }),
      );
      const res = await reactionsRoute.PUT(makeJsonReq('PUT', JSON.stringify({ target_type: 'story', target_id: 'e1', reaction: 'insightful' })));
      expect(res.status).toBe(502);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const j = await res.json();
      expect(j).toEqual({ error: 'Something went wrong. Please try again later.' });
      expect(JSON.stringify(j)).not.toContain(secretText);
    }

    testEnv.BACKEND_API!.fetch.mockRejectedValueOnce(new Error(`boom ${secretText}`));
    const resNet = await countsRoute.GET(makeGetReq('/api/reactions/counts', `?targets=story:${secretText}`));
    expect(resNet.status).toBe(502);
    expect(await resNet.json()).toEqual({ error: 'Something went wrong. Please try again later.' });

    await reactionsRoute.PUT(makeJsonReq('PUT', `{bad ${secretText}`));
    const logged = spies.flatMap((s) => s.mock.calls).map((a) => a.join(' ')).join('\n');
    expect(logged).not.toContain(secretText);
  });
});
