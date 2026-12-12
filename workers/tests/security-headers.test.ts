import { describe, it, expect } from 'vitest';
import { route } from '../src/router';
import { isCorsEligible, buildCorsConfig, buildCorsHeaders } from '../src/utils/cors';
import { API_SECURITY_HEADERS } from '../src/utils/security-headers';
import { buildSignedRequest } from '../src/utils/hmac';
import { createMockEnv, createMockD1Database, createMockKVNamespace, TEST_SECRET } from './setup';

const env = () => createMockEnv({ DB: createMockD1Database(true), CACHE: createMockKVNamespace() });
const req = (path: string, init: RequestInit = {}) =>
  new Request(`http://localhost${path}`, { ...init, headers: { Origin: 'https://other.example', ...(init.headers as Record<string, string>) } });

function expectSecurityHeaders(res: Response) {
  for (const [k, v] of Object.entries(API_SECURITY_HEADERS)) expect(res.headers.get(k), k).toBe(v);
}

describe('backend security headers', () => {
  it('sets every header on a public response, a 401, a 404 and a preflight', async () => {
    const e = env();
    const responses = await Promise.all([
      route(req('/api/v1/topics'), e),
      route(req('/api/v1/feed'), e),
      route(req('/api/v1/nope'), e),
      route(req('/api/v1/events', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'GET' } }), e),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 401, 404, 204]);
    responses.forEach(expectSecurityHeaders);
  });

  it('enforces no CSP yet: the policy is report-only and denies framing with X-Frame-Options', () => {
    expect(API_SECURITY_HEADERS['Content-Security-Policy']).toBeUndefined();
    expect(API_SECURITY_HEADERS['Content-Security-Policy-Report-Only']).toBe("default-src 'none'");
    expect(API_SECURITY_HEADERS['X-Frame-Options']).toBe('DENY');
  });
});

describe('backend CORS', () => {
  const publicGets = [
    '/api/v1/health',
    '/api/v1/articles/12',
    '/api/v1/events',
    '/api/v1/events/abc123',
    '/api/v1/events/abc123/community',
    '/api/v1/events/abc123/community/intelligence',
    '/api/v1/community/posts/p1/replies',
    '/api/v1/topics',
    '/api/v1/sources',
  ];
  const notEligible: [string, string][] = [
    ['GET', '/api/v1/feed'],
    ['GET', '/api/v1/feed/for-you'],
    ['GET', '/api/v1/saved'],
    ['POST', '/api/v1/saved'],
    ['POST', '/api/v1/hide'],
    ['GET', '/api/v1/follows'],
    ['PATCH', '/api/v1/community/profile'],
    ['POST', '/api/v1/events/abc123/community'],
    ['POST', '/api/v1/events/abc123/brief'],
    ['POST', '/internal/v1/articles'],
    ['GET', '/internal/v1/events/abc/community/signals/candidates'],
    ['GET', '/api/v1/events/abc/../../internal'],
  ];

  it('allows only GET on the public, unsigned read routes', () => {
    for (const p of publicGets) expect(isCorsEligible(new Request(`http://x${p}`)), p).toBe(true);
    for (const [method, p] of notEligible) expect(isCorsEligible(new Request(`http://x${p}`, { method })), `${method} ${p}`).toBe(false);
  });

  it('treats a preflight by the method it asks for', () => {
    const pre = (m: string, p: string) => new Request(`http://x${p}`, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': m } });
    expect(isCorsEligible(pre('GET', '/api/v1/events'))).toBe(true);
    expect(isCorsEligible(pre('POST', '/api/v1/events'))).toBe(false);
    expect(isCorsEligible(pre('GET', '/api/v1/saved'))).toBe(false);
    expect(isCorsEligible(pre('get', '/api/v1/events'))).toBe(true);
    expect(isCorsEligible(pre('post', '/api/v1/events'))).toBe(false);
  });

  it('sends Allow-Origin * with GET only and no allowed request headers on a public route', () => {
    const h = buildCorsHeaders(req('/api/v1/events'), buildCorsConfig(env()));
    expect(h['Access-Control-Allow-Origin']).toBe('*');
    expect(h['Access-Control-Allow-Methods']).toBe('GET, OPTIONS');
    expect(h['Access-Control-Allow-Headers']).toBeUndefined();
    expect(h['Access-Control-Allow-Credentials']).toBeUndefined();
    expect(h['Access-Control-Expose-Headers']).toContain('X-RateLimit-Remaining');
  });

  it('sends no CORS headers on signed, user or internal routes, including their preflights', async () => {
    const e = env();
    const signedFeed = await buildSignedRequest(req('/api/v1/feed'), TEST_SECRET, 'n-cors-1', Math.floor(Date.now() / 1000));
    const responses = await Promise.all([
      route(signedFeed, e),
      route(req('/api/v1/saved', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-hmac-signature' } }), e),
      route(req('/internal/v1/articles', { method: 'POST', body: '{}' }), e),
    ]);
    expect(responses[0].status).toBe(200);
    for (const res of responses) {
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(res.headers.get('Access-Control-Allow-Headers')).toBeNull();
    }
  });

  it('answers a cross-origin GET on a public route with Allow-Origin', async () => {
    const res = await route(req('/api/v1/topics'), env());
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});
