import { describe, it, expect } from 'vitest';
import { route } from '../src/router';
import { createMockEnv, createMockD1Database, createMockKVNamespace, TEST_SECRET } from './setup';
import { buildSignedRequest } from '../src/utils/hmac';
import type { ApiResponse } from '../src/types';

describe('Integration', () => {
  function makeEnv() {
    return createMockEnv({ DB: createMockD1Database(true), CACHE: createMockKVNamespace() });
  }

  async function signedRequest(url: string, method: string, body?: Record<string, any>, isInternal = false, explicitUserId?: string): Promise<Request> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (isInternal) headers['X-Token-ID'] = 'test-token';

    let userId = explicitUserId;
    if (userId === undefined) {
      try {
        const parsedUrl = new URL(url);
        userId = parsedUrl.searchParams.get('user_id') || undefined;
      } catch {}
      if (!userId && body && typeof body.user_id === 'string') {
        userId = body.user_id;
      }
    }

    if (userId) {
      headers['X-Authenticated-User-Id'] = userId;
    }

    const req = new Request(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const ts = Math.floor(Date.now() / 1000);
    return buildSignedRequest(req, TEST_SECRET, `nonce-${ts}`, ts);
  }

  it('full public API flow', async () => {
    const env = makeEnv();

    // Health check
    const healthReq = await signedRequest('http://localhost/api/v1/health', 'GET');
    const healthRes = await route(healthReq, env);
    // The mock database has no completed pipeline run, so health reports degraded.
    expect(healthRes.status).toBe(503);
    expect(((await healthRes.json()) as ApiResponse<any>).data.status).toBe('degraded');

    // Get feed
    const feedReq = await signedRequest('http://localhost/api/v1/feed', 'GET');
    const feedRes = await route(feedReq, env);
    expect(feedRes.status).toBe(200);
    const feedJson = (await feedRes.json()) as ApiResponse<any>;
    expect(feedJson.success).toBe(true);
    expect(feedJson.data.items).toBeDefined();
    expect(feedJson.data.items.length).toBeGreaterThan(0);
    expect(feedJson.data.items[0].topics).toContain('AI Integration Topic');
    expect(feedJson.data.items[0].events[0].title).toBe('AI Integration Event');
    expect(feedJson.data.items[0].events[0].hash).toBe('evt-hash');
    expect(feedJson.data.items[0].source).toBe('Integration Source');

    // Get event detail
    const eventReq = await signedRequest('http://localhost/api/v1/events/evt-hash', 'GET');
    const eventRes = await route(eventReq, env);
    expect(eventRes.status).toBe(200);
    const eventJson = (await eventRes.json()) as ApiResponse<any>;
    expect(eventJson.success).toBe(true);
    expect(eventJson.data.event.title).toBe('AI Integration Event');
    expect(eventJson.data.articles.length).toBeGreaterThan(0);

    // Set preferences
    const prefsReq = await signedRequest('http://localhost/api/v1/preferences', 'POST', {
      user_id: 'integration-user',
      preferred_topics: ['artificial-intelligence'],
      digest_frequency: 'daily',
    });
    const prefsRes = await route(prefsReq, env);
    expect(prefsRes.status).toBe(200);

    // Get preferences
    const getPrefsReq = await signedRequest('http://localhost/api/v1/preferences?user_id=integration-user', 'GET');
    const getPrefsRes = await route(getPrefsReq, env);
    expect(getPrefsRes.status).toBe(200);
    const prefsJson = (await getPrefsRes.json()) as ApiResponse<any>;
    expect(prefsJson.data.user_id).toBe('integration-user');

    // Save article
    const saveReq = await signedRequest('http://localhost/api/v1/saved', 'POST', {
      user_id: 'integration-user',
      article_raw_id: 1,
      note: 'Important',
    });
    const saveRes = await route(saveReq, env);
    expect(saveRes.status).toBe(201);

    // List saved
    const listReq = await signedRequest('http://localhost/api/v1/saved?user_id=integration-user', 'GET');
    const listRes = await route(listReq, env);
    expect(listRes.status).toBe(200);

    // Hide story
    const hideReq = await signedRequest('http://localhost/api/v1/hide', 'POST', {
      user_id: 'integration-user',
      article_raw_id: 2,
    });
    const hideRes = await route(hideReq, env);
    expect(hideRes.status).toBe(201);
  });

  it('CORS headers present on responses', async () => {
    const env = makeEnv();
    const req = await signedRequest('http://localhost/api/v1/health', 'GET');
    const res = await route(req, env);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeTruthy();
    expect(res.headers.get('Access-Control-Allow-Methods')).toBeTruthy();
  });

  it('rate limit headers present', async () => {
    const env = makeEnv();
    const req = await signedRequest('http://localhost/api/v1/health', 'GET');
    const res = await route(req, env);
    expect(res.headers.get('X-RateLimit-Limit')).toBeTruthy();
    expect(res.headers.get('X-RateLimit-Remaining')).toBeTruthy();
  });

  it('rejects unauthenticated request', async () => {
    const env = makeEnv();
    const req = new Request('http://localhost/api/v1/feed', { method: 'GET' });
    const res = await route(req, env);
    expect(res.status).toBe(401);
  });

  it('rejects request with bad HMAC', async () => {
    const env = makeEnv();
    const req = new Request('http://localhost/api/v1/feed', {
      method: 'GET',
      headers: {
        'X-HMAC-Signature': 'bad-sig',
        'X-Nonce': 'nonce',
        'X-Timestamp': String(Math.floor(Date.now() / 1000)),
      },
    });
    const res = await route(req, env);
    expect(res.status).toBe(401);
  });
});
