/// <reference types="vite/client" />
/**
 * A brand-new visitor (cookie id with no users row yet) can post, reply, vote and
 * report without a foreign-key failure, and visitors who already exist are unaffected.
 * Runs against an isolated local D1 (Miniflare) with the real schema, which enables
 * foreign keys. See pipeline-e2e.test.ts for why `cloudflare:test-internal` is imported.
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-e2e.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { route } from '../src/router';
import { generateHmac } from '../src/utils/hmac';
import { createMockEnv } from './setup';
import type { Env } from '../src/types';

const bindings = workerEnv as unknown as { DB: D1Database; CACHE: KVNamespace };
const DB = bindings.DB;
const EVENT_HASH = 'new-visitor-event';
const EXISTING = 'existing-visitor-0000000000001';
const NEWCOMER = 'brand-new-visitor-000000000002';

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

/** Signed public request bound to a visitor id, as the frontend BFF sends it. */
async function call(method: string, path: string, userId: string, body?: unknown): Promise<Response> {
  const text = body === undefined ? '' : JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const nonce = `nonce-${ts}-${++seq}`;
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
        'CF-Connecting-IP': `203.0.113.${(seq % 200) + 1}`,
      },
      body: text || undefined,
    }),
    env
  );
}

const userRow = (id: string) =>
  DB.prepare('SELECT id, created_at, last_active_at, acknowledged_through FROM users WHERE id = ?1').bind(id).first<any>();

describe('community writes for a brand-new visitor (local D1)', () => {
  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare("INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES (?1, 1760000000, 1760000000, 1760000000)")
      .bind(EXISTING).run();
    await DB.prepare("INSERT INTO events (id, event_hash, title, severity, started_at) VALUES (1, ?1, 'New visitor event', 'medium', 1760000000)")
      .bind(EVENT_HASH).run();
    await DB.prepare("INSERT INTO community_posts (id, event_id, user_id, body, status) VALUES ('seed-post', 1, ?1, 'Existing post', 'active')")
      .bind(EXISTING).run();
    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  it('starts with no users row for the newcomer', async () => {
    expect(await userRow(NEWCOMER)).toBeNull();
  });

  it('lets a new visitor create a post', async () => {
    const res = await call('POST', `/api/v1/events/${EVENT_HASH}/community`, NEWCOMER, { body: 'First post' });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as any).data.id;
    const post = await DB.prepare('SELECT user_id, body FROM community_posts WHERE id = ?1').bind(id).first<any>();
    expect(post).toEqual({ user_id: NEWCOMER, body: 'First post' });
    expect(await userRow(NEWCOMER)).not.toBeNull();
  });

  it('lets a new visitor reply', async () => {
    const res = await call('POST', '/api/v1/community/posts/seed-post/replies', NEWCOMER, { body: 'First reply' });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as any).data.id;
    const reply = await DB.prepare('SELECT user_id, parent_id FROM community_posts WHERE id = ?1').bind(id).first<any>();
    expect(reply).toEqual({ user_id: NEWCOMER, parent_id: 'seed-post' });
  });

  it('lets a new visitor vote', async () => {
    const res = await call('PUT', '/api/v1/community/posts/seed-post/vote', NEWCOMER);
    expect(res.status).toBe(200);
    const vote = await DB.prepare('SELECT COUNT(*) AS n FROM community_votes WHERE post_id = ?1 AND user_id = ?2')
      .bind('seed-post', NEWCOMER).first<any>();
    expect(vote.n).toBe(1);
  });

  it('lets a new visitor report', async () => {
    const res = await call('POST', '/api/v1/community/posts/seed-post/report', NEWCOMER, { reason: 'spam' });
    expect(res.status).toBe(200);
    const report = await DB.prepare('SELECT COUNT(*) AS n FROM community_reports WHERE post_id = ?1 AND user_id = ?2')
      .bind('seed-post', NEWCOMER).first<any>();
    expect(report.n).toBe(1);
  });

  it('does not create a users row when the request is rejected', async () => {
    const res = await call('PUT', '/api/v1/community/posts/missing-post/vote', NEWCOMER);
    expect(res.status).toBe(404);
    const blank = await call('POST', `/api/v1/events/${EVENT_HASH}/community`, NEWCOMER, { body: '   ' });
    expect(blank.status).toBe(400);
    expect(await userRow(NEWCOMER)).toBeNull();
  });

  it('leaves an existing visitor and their posts unchanged', async () => {
    const before = await userRow(EXISTING);
    const res = await call('POST', `/api/v1/events/${EVENT_HASH}/community`, EXISTING, { body: 'Another post' });
    expect(res.status).toBe(201);
    const after = await userRow(EXISTING);
    // Same identity and creation time; only last_active_at may be refreshed.
    expect(after.id).toBe(before.id);
    expect(after.created_at).toBe(before.created_at);
    expect(after.acknowledged_through).toBe(before.acknowledged_through);
    const users = await DB.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?1').bind(EXISTING).first<any>();
    expect(users.n).toBe(1);
    const seed = await DB.prepare("SELECT user_id, body, status FROM community_posts WHERE id = 'seed-post'").first<any>();
    expect(seed).toEqual({ user_id: EXISTING, body: 'Existing post', status: 'active' });
  });

  it('still lists posts for anonymous reads', async () => {
    const res = await route(new Request(`http://localhost/api/v1/events/${EVENT_HASH}/community`, { method: 'GET' }), env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.items.map((p: any) => p.id)).toEqual(['seed-post']);
  });
});
