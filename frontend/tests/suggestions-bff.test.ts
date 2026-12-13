import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import * as routeModule from '../src/app/api/suggestions/route';
import { generateHmac } from '../src/utils/hmac';
import { env } from 'cloudflare:workers';

vi.mock('cloudflare:workers', () => ({
  env: {
    HMAC_SECRET: undefined,
    BACKEND_API: undefined,
  },
}));

type MockedEnv = {
  HMAC_SECRET: string | undefined;
  BACKEND_API: { fetch: Mock } | undefined;
};
const testEnv = env as unknown as MockedEnv;

function makePostRequest(rawBody: string, headers: Record<string, string> = {}) {
  const req = new Request('http://localhost/api/suggestions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: rawBody,
  });
  return Object.assign(req, { nextUrl: new URL('http://localhost/api/suggestions') }) as unknown as NextRequest;
}

describe('BFF /api/suggestions Route', () => {
  beforeEach(() => {
    testEnv.HMAC_SECRET = 'test-secret';
    testEnv.BACKEND_API = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports POST only', () => {
    expect(typeof routeModule.POST).toBe('function');
    expect('GET' in routeModule).toBe(false);
    expect('PUT' in routeModule).toBe(false);
    expect('PATCH' in routeModule).toBe(false);
    expect('DELETE' in routeModule).toBe(false);
  });

  it('returns 500 when HMAC_SECRET or BACKEND_API is missing', async () => {
    testEnv.HMAC_SECRET = undefined;
    const res1 = await routeModule.POST(makePostRequest(JSON.stringify({ message: 'Hello world', kind: 'idea' })));
    expect(res1.status).toBe(500);

    testEnv.HMAC_SECRET = 'test-secret';
    const res2 = await routeModule.POST(makePostRequest(JSON.stringify({ message: 'Hello world', kind: 'idea' })));
    expect(res2.status).toBe(500);
  });

  it('returns 400 on invalid JSON or non-object body without calling backend', async () => {
    const mockFetch = vi.fn();
    testEnv.BACKEND_API = { fetch: mockFetch };

    const resBadJson = await routeModule.POST(makePostRequest('{bad json'));
    expect(resBadJson.status).toBe(400);

    const resArray = await routeModule.POST(makePostRequest(JSON.stringify(['nope'])));
    expect(resArray.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('signs POST /api/v1/suggestions without user_id and passes through 201 and client IP', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { received: true } }), {
        status: 201,
        headers: { 'Content-Type': 'application/json', 'X-RateLimit-Limit': '3', 'X-RateLimit-Remaining': '2' },
      }),
    );
    testEnv.BACKEND_API = { fetch: mockFetch };

    const res = await routeModule.POST(
      makePostRequest(JSON.stringify({ message: 'Add topic filters', kind: 'idea', extra: 'drop-me' }), {
        'cf-connecting-ip': '203.0.113.10',
      }),
    );

    expect(res.status).toBe(201);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('2');
    expect(await res.json()).toEqual({ success: true, data: { received: true } });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const sentReq: Request = mockFetch.mock.calls[0][0];
    expect(sentReq.method).toBe('POST');
    expect(sentReq.url).toBe('http://backend/api/v1/suggestions');
    expect(sentReq.headers.get('cf-connecting-ip')).toBe('203.0.113.10');
    expect(sentReq.headers.get('X-Authenticated-User-Id')).toBeNull();

    const sentBody = await sentReq.text();
    expect(JSON.parse(sentBody)).toEqual({ message: 'Add topic filters', kind: 'idea' });

    const expectedSig = await generateHmac(
      {
        method: 'POST',
        path: '/api/v1/suggestions',
        timestamp: Number(sentReq.headers.get('X-Timestamp')),
        nonce: sentReq.headers.get('X-Nonce')!,
        body: sentBody,
      },
      'test-secret',
    );
    expect(sentReq.headers.get('X-HMAC-Signature')).toBe(expectedSig);
  });

  it('passes through 400 and 429 with fixed short error messages and never echoes backend text', async () => {
    testEnv.BACKEND_API = {
      fetch: vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: false, error: 'secret-backend-400-text' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: false, error: 'secret-backend-429-text' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '3600', 'X-RateLimit-Remaining': '0' },
          }),
        ),
    };

    const res400 = await routeModule.POST(makePostRequest(JSON.stringify({ message: 'abc', kind: 'idea' })));
    expect(res400.status).toBe(400);
    const body400 = await res400.json() as { error: string };
    expect(body400).toEqual({ error: 'Please check your suggestion and try again.' });
    expect(JSON.stringify(body400)).not.toContain('secret-backend-400-text');

    const res429 = await routeModule.POST(makePostRequest(JSON.stringify({ message: 'Valid suggestion', kind: 'idea' })));
    expect(res429.status).toBe(429);
    expect(res429.headers.get('Retry-After')).toBe('3600');
    expect(res429.headers.get('X-RateLimit-Remaining')).toBe('0');
    const body429 = await res429.json() as { error: string };
    expect(body429).toEqual({ error: 'Too many suggestions right now. Please try again later.' });
    expect(JSON.stringify(body429)).not.toContain('secret-backend-429-text');
  });

  it.each([401, 403, 404, 500, 503])(
    'maps backend %i to generic 502 with fixed message and no backend text',
    async (status) => {
      const backendSecret = `internal-detail-${status}-leaked`;
      testEnv.BACKEND_API = {
        fetch: vi.fn().mockResolvedValueOnce(
          new Response(JSON.stringify({ success: false, error: backendSecret }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      };

      const res = await routeModule.POST(makePostRequest(JSON.stringify({ message: 'Valid suggestion', kind: 'idea' })));
      expect(res.status).toBe(502);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const body = await res.json();
      expect(body).toEqual({ error: 'Something went wrong. Please try again later.' });
      expect(JSON.stringify(body)).not.toContain(backendSecret);
    },
  );

  it('maps network failure to generic 502 with fixed message and never logs message text', async () => {
    const secretText = 'zq-private-suggestion-phrase-8472';
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );

    testEnv.BACKEND_API = {
      fetch: vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { received: true } }), { status: 201 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error: 'Rate limit exceeded' }), { status: 429 }))
        .mockRejectedValueOnce(new Error(`boom ${secretText}`)),
    };

    await routeModule.POST(makePostRequest(JSON.stringify({ message: secretText, kind: 'idea' })));
    await routeModule.POST(makePostRequest(JSON.stringify({ message: secretText, kind: 'idea' })));
    await routeModule.POST(makePostRequest(`{bad ${secretText}`));
    const resErr = await routeModule.POST(makePostRequest(JSON.stringify({ message: secretText, kind: 'idea' })));
    expect(resErr.status).toBe(502);
    expect(await resErr.json()).toEqual({ error: 'Something went wrong. Please try again later.' });

    const logged = spies
      .flatMap((s) => s.mock.calls)
      .map((args) => args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ''}` : String(a))).join(' '))
      .join('\n');
    expect(logged).not.toContain(secretText);
  });
});
