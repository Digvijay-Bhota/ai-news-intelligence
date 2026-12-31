import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '../src/app/api/events/[hash]/explain/route';
import { env } from 'cloudflare:workers';

vi.mock('cloudflare:workers', () => ({ env: { HMAC_SECRET: undefined, BACKEND_API: undefined } }));

const testEnv = env as unknown as { HMAC_SECRET?: string; BACKEND_API?: { fetch: Mock } };

const call = (hash: string) =>
  POST(
    new Request(`http://localhost/api/events/${hash}/explain`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.5' },
    }) as unknown as NextRequest,
    { params: Promise.resolve({ hash }) },
  );

describe('BFF POST /api/events/[hash]/explain', () => {
  beforeEach(() => {
    testEnv.HMAC_SECRET = 'test-secret';
    testEnv.BACKEND_API = { fetch: vi.fn() };
  });

  it('signs the request, forwards the client IP and returns the answer', async () => {
    testEnv.BACKEND_API!.fetch.mockResolvedValue(Response.json({ success: true, data: { explanation: 'x', terms: [] } }));
    const res = await call('abc123');
    const sent = testEnv.BACKEND_API!.fetch.mock.calls[0][0] as Request;

    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(new URL(sent.url).pathname).toBe('/api/v1/events/abc123/explain');
    expect(sent.headers.get('X-HMAC-Signature')).toBeTruthy();
    expect(sent.headers.get('cf-connecting-ip')).toBe('203.0.113.5');
  });

  it('rejects a malformed hash without calling the backend', async () => {
    expect((await call('../internal')).status).toBe(404);
    expect(testEnv.BACKEND_API!.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [429, 429],
    [503, 503],
    [500, 502],
  ])('maps backend %i to %i without echoing backend text', async (backendStatus, expected) => {
    testEnv.BACKEND_API!.fetch.mockResolvedValue(new Response('secret internals', { status: backendStatus }));
    const res = await call('abc123');
    expect(res.status).toBe(expected);
    expect(await res.text()).not.toContain('internals');
  });
});
