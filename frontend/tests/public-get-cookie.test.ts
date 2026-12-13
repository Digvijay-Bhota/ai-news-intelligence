/**
 * Public cacheable GET routes read the visitor cookie without minting it (no Set-Cookie),
 * while per-user routes continue minting ai_news_user_id for new visitors.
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

import { GET as getEvents } from '../src/app/api/events/route';
import { GET as getEventDetail } from '../src/app/api/events/[hash]/route';
import { GET as getTopics } from '../src/app/api/topics/route';
import { GET as getSources } from '../src/app/api/sources/route';
import { GET as getFeed } from '../src/app/api/feed/route';
import { GET as getArticle } from '../src/app/api/articles/[id]/route';
import { GET as getFollows } from '../src/app/api/follows/route';
import { GET as getPreferences } from '../src/app/api/preferences/route';
import { GET as getInteractions } from '../src/app/api/v1/community/me/interactions/route';
import { GET as getProfile } from '../src/app/api/v1/community/profile/route';

type MockedEnv = { HMAC_SECRET: string | undefined; BACKEND_API: { fetch: Mock } | undefined };
const testEnv = env as unknown as MockedEnv;

const req = (path: string) => new NextRequest(`https://localhost${path}`, { method: 'GET' });

describe('public GET vs per-user route cookie handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.jar.clear();
    testEnv.HMAC_SECRET = 'test-secret';
    testEnv.BACKEND_API = {
      fetch: vi.fn(async () => new Response(JSON.stringify({ success: true, data: {} }), { status: 200 })),
    };
  });

  const publicGetCases: [string, () => Promise<Response>][] = [
    ['/api/events', () => getEvents(req('/api/events?sort=priority'))],
    ['/api/events/[hash]', () => getEventDetail(req('/api/events/e1'), { params: Promise.resolve({ hash: 'e1' }) })],
    ['/api/topics', () => getTopics(req('/api/topics'))],
    ['/api/sources', () => getSources(req('/api/sources'))],
    ['/api/feed', () => getFeed(req('/api/feed'))],
    ['/api/articles/[id]', () => getArticle(req('/api/articles/42'), { params: Promise.resolve({ id: '42' }) })],
  ];

  it.each(publicGetCases)('%s sets no ai_news_user_id cookie on anonymous GETs and keeps response/Cache-Control', async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('Cache-Control')).toBeNull();
    expect(store.set).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ success: true, data: {} });
  });

  it.each(publicGetCases)('%s sets no cookie when visitor already has one', async (_name, call) => {
    store.jar.set(COOKIE, 'existing-visitor');
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(store.set).not.toHaveBeenCalled();
  });

  it.each([
    ['/api/follows', () => getFollows(req('/api/follows'))],
    ['/api/preferences', () => getPreferences(req('/api/preferences'))],
    ['/api/v1/community/me/interactions', () => getInteractions(req('/api/v1/community/me/interactions'))],
    ['/api/v1/community/profile', () => getProfile(req('/api/v1/community/profile'))],
  ])('per-user route %s still mints ai_news_user_id for a new visitor', async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(store.set).toHaveBeenCalledTimes(1);
    const [name, value, opts] = store.set.mock.calls[0];
    expect(name).toBe(COOKIE);
    expect(value).toMatch(/^[0-9a-f-]{36}$/);
    expect(opts).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/', maxAge: 31536000 });
  });
});
