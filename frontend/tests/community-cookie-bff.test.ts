/**
 * Public cacheable community GETs must never set a cookie; only state-changing
 * requests (and private no-store reads that need an identity) mint the visitor cookie.
 * Uses the real session helpers over a mocked next/headers cookie store.
 */
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { env } from 'cloudflare:workers';
import { NextRequest } from 'next/server';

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

import { GET as getPosts, POST as postPost } from '../src/app/api/v1/events/[hash]/community/route';
import { GET as getIntelligence } from '../src/app/api/v1/events/[hash]/community/intelligence/route';
import { GET as getReplies, POST as postReply } from '../src/app/api/v1/community/posts/[postId]/replies/route';
import { PUT as putVote } from '../src/app/api/v1/community/posts/[postId]/vote/route';
import { POST as postReport } from '../src/app/api/v1/community/posts/[postId]/report/route';
import { GET as getInteractions } from '../src/app/api/v1/community/me/interactions/route';

type MockedEnv = { HMAC_SECRET: string | undefined; BACKEND_API: { fetch: Mock } | undefined };
const testEnv = env as unknown as MockedEnv;
const hashParams = { params: Promise.resolve({ hash: 'abc123' }) };
const postParams = { params: Promise.resolve({ postId: 'post-1' }) };

const req = (path: string, method = 'GET', body?: unknown) =>
  new NextRequest(`https://localhost${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const lastBackendRequest = () => testEnv.BACKEND_API!.fetch.mock.calls.at(-1)![0] as Request;

describe('community BFF cookie handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.jar.clear();
    testEnv.HMAC_SECRET = 'test-secret';
    testEnv.BACKEND_API = { fetch: vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })) };
  });

  describe('public cacheable GET', () => {
    it.each([
      ['posts', () => getPosts(req('/api/v1/events/abc123/community'), hashParams), 'public, s-maxage=60'],
      ['replies', () => getReplies(req('/api/v1/community/posts/post-1/replies'), postParams), 'public, s-maxage=60'],
      ['intelligence', () => getIntelligence(req('/api/v1/events/abc123/community/intelligence'), hashParams), 'public, s-maxage=300'],
    ])('%s: no Set-Cookie and Cache-Control unchanged for a visitor without a cookie', async (_n, call, cacheControl) => {
      const res = await call();
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(store.set).not.toHaveBeenCalled();
      expect(res.headers.get('Cache-Control')).toBe(cacheControl);
      // Anonymous: signed, but bound to no visitor id.
      expect(lastBackendRequest().headers.get('X-Authenticated-User-Id')).toBeNull();
      expect(lastBackendRequest().headers.get('X-HMAC-Signature')).toBeTruthy();
    });

    it('reads an existing cookie without setting one', async () => {
      store.jar.set(COOKIE, 'existing-visitor');
      const res = await getPosts(req('/api/v1/events/abc123/community'), hashParams);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(store.set).not.toHaveBeenCalled();
      expect(lastBackendRequest().headers.get('X-Authenticated-User-Id')).toBe('existing-visitor');
    });
  });

  describe('state-changing requests', () => {
    it.each([
      ['create post', () => postPost(req('/api/v1/events/abc123/community', 'POST', { body: 'hi' }), hashParams)],
      ['reply', () => postReply(req('/api/v1/community/posts/post-1/replies', 'POST', { body: 'hi' }), postParams)],
      ['vote', () => putVote(req('/api/v1/community/posts/post-1/vote', 'PUT'), postParams)],
      ['report', () => postReport(req('/api/v1/community/posts/post-1/report', 'POST', { reason: 'spam' }), postParams)],
    ])('%s mints the cookie for a new visitor and forwards its id', async (_n, call) => {
      const res = await call();
      expect(res.status).toBe(200);
      expect(store.set).toHaveBeenCalledTimes(1);
      const [name, value, opts] = store.set.mock.calls[0];
      expect(name).toBe(COOKIE);
      expect(value).toMatch(/^[0-9a-f-]{36}$/);
      expect(opts).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/', maxAge: 31536000 });
      expect(lastBackendRequest().headers.get('X-Authenticated-User-Id')).toBe(value);
    });

    it('does not mint again when the visitor already has a cookie', async () => {
      store.jar.set(COOKIE, 'existing-visitor');
      await postPost(req('/api/v1/events/abc123/community', 'POST', { body: 'hi' }), hashParams);
      expect(store.set).not.toHaveBeenCalled();
      expect(lastBackendRequest().headers.get('X-Authenticated-User-Id')).toBe('existing-visitor');
    });
  });

  it('private no-store reads that need an identity keep minting', async () => {
    const res = await getInteractions(req('/api/v1/community/me/interactions'));
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(lastBackendRequest().headers.get('X-Authenticated-User-Id')).toBeTruthy();
  });
});
