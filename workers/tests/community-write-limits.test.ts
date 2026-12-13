/// <reference types="vite/client" />
/**
 * Community writes have their own per-client hourly limits (post 5, reply 10, vote 60,
 * report 10), and a post is auto-flagged only by 5 distinct reporters. Runs against an
 * isolated local D1 (Miniflare) with the real schema. See pipeline-e2e.test.ts for why
 * `cloudflare:test-internal` is imported.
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
const EVENT_HASH = 'write-limit-event';
const AUTHOR = 'author-0000000000000000000001';
const IP_A = '198.51.100.10';
const IP_B = '198.51.100.11';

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

/** Signed public request from a visitor id and client IP, as the frontend BFF sends it. */
async function call(method: string, path: string, userId: string, ip: string, body?: unknown): Promise<Response> {
  const text = body === undefined ? '' : JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const nonce = `wl-nonce-${ts}-${++seq}`;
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

const post = (ip: string, user = 'u-post') => call('POST', `/api/v1/events/${EVENT_HASH}/community`, user, ip, { body: 'hello' });
const reply = (ip: string, user = 'u-reply') => call('POST', '/api/v1/community/posts/p0/replies', user, ip, { body: 'hello' });
const vote = (ip: string, i: number, user = 'u-vote') =>
  call(i % 2 === 0 ? 'PUT' : 'DELETE', '/api/v1/community/posts/p0/vote', user, ip);
const report = (ip: string, postId: string, user: string) =>
  call('POST', `/api/v1/community/posts/${postId}/report`, user, ip, { reason: 'spam' });

async function statuses(n: number, fn: (i: number) => Promise<Response>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await fn(i)).status);
  return out;
}

const postStatus = (id: string) =>
  DB.prepare('SELECT status FROM community_posts WHERE id = ?1').bind(id).first<{ status: string }>().then((r) => r?.status);
const reportCount = (id: string) =>
  DB.prepare('SELECT COUNT(*) AS n FROM community_reports WHERE post_id = ?1').bind(id).first<{ n: number }>().then((r) => r?.n);
const flagAudits = (id: string) =>
  DB.prepare("SELECT COUNT(*) AS n FROM moderation_audits WHERE post_id = ?1 AND new_state = 'flagged'")
    .bind(id).first<{ n: number }>().then((r) => r?.n);

describe('community write limits (local D1)', () => {
  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('DELETE FROM rate_limit_logs').run();
    await DB.prepare("INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES (?1, 1760000000, 1760000000, 1760000000)")
      .bind(AUTHOR).run();
    await DB.prepare("INSERT INTO events (id, event_hash, title, severity, started_at) VALUES (1, ?1, 'Write limit event', 'medium', 1760000000)")
      .bind(EVENT_HASH).run();
    for (let i = 0; i <= 12; i++) {
      await DB.prepare("INSERT INTO community_posts (id, event_id, user_id, body, status) VALUES (?1, 1, ?2, 'Seed post', 'active')")
        .bind(`p${i}`, AUTHOR).run();
    }
    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  it('posts: 5 per hour, 429 with Retry-After on the 6th, another client unaffected', async () => {
    expect(await statuses(5, () => post(IP_A))).toEqual([201, 201, 201, 201, 201]);
    const blocked = await post(IP_A);
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(3600);
    expect((await post(IP_B)).status).toBe(201);
  });

  it('replies: 10 per hour, 429 on the 11th, another client unaffected', async () => {
    expect(await statuses(10, () => reply(IP_A))).toEqual(Array(10).fill(201));
    const blocked = await reply(IP_A);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await reply(IP_B)).status).toBe(201);
  });

  it('votes: 60 per hour (PUT and DELETE share it), 429 on the 61st, another client unaffected', async () => {
    expect(await statuses(60, (i) => vote(IP_A, i))).toEqual(Array(60).fill(200));
    const blocked = await vote(IP_A, 60);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await vote(IP_B, 0)).status).toBe(200);
  });

  it('reports: 10 per hour, 429 on the 11th, another client unaffected', async () => {
    expect(await statuses(10, (i) => report(IP_A, `p${i}`, 'u-report'))).toEqual(Array(10).fill(200));
    const blocked = await report(IP_A, 'p10', 'u-report');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await report(IP_B, 'p10', 'u-report')).status).toBe(200);
  });

  it('each write kind has its own counter, and reads are not limited by them', async () => {
    await statuses(5, () => post(IP_A));
    expect((await post(IP_A)).status).toBe(429);
    expect((await reply(IP_A)).status).toBe(201);
    expect((await vote(IP_A, 0)).status).toBe(200);
    const read = await route(new Request(`http://localhost/api/v1/events/${EVENT_HASH}/community`, {
      method: 'GET',
      headers: { 'CF-Connecting-IP': IP_A },
    }), env);
    expect(read.status).toBe(200);
  });

  it('a rejected write does not insert a post', async () => {
    await statuses(6, () => post(IP_A));
    const n = await DB.prepare("SELECT COUNT(*) AS n FROM community_posts WHERE parent_id IS NULL AND body = 'hello'").first<{ n: number }>();
    expect(n?.n).toBe(5);
  });
});

describe('report threshold counts distinct reporters (local D1)', () => {
  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('DELETE FROM rate_limit_logs').run();
    await DB.prepare("INSERT INTO users (id, created_at, last_active_at, acknowledged_through) VALUES (?1, 1760000000, 1760000000, 1760000000)")
      .bind(AUTHOR).run();
    await DB.prepare("INSERT INTO events (id, event_hash, title, severity, started_at) VALUES (1, ?1, 'Write limit event', 'medium', 1760000000)")
      .bind(EVENT_HASH).run();
    await DB.prepare("INSERT INTO community_posts (id, event_id, user_id, body, status) VALUES ('target', 1, ?1, 'Seed post', 'active')")
      .bind(AUTHOR).run();
    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  it('one user reporting the same post five times flags nothing', async () => {
    for (let i = 0; i < 5; i++) expect((await report(IP_A, 'target', 'reporter-solo')).status).toBe(200);
    expect(await reportCount('target')).toBe(1);
    expect(await postStatus('target')).toBe('active');
    expect(await flagAudits('target')).toBe(0);
  });

  it('four distinct reporters do not flag; the fifth does, once', async () => {
    for (let i = 1; i <= 4; i++) await report(IP_A, 'target', `reporter-${i}`);
    expect(await postStatus('target')).toBe('active');
    await report(IP_A, 'target', 'reporter-5');
    expect(await reportCount('target')).toBe(5);
    expect(await postStatus('target')).toBe('flagged');
    expect(await flagAudits('target')).toBe(1);
    await report(IP_A, 'target', 'reporter-6');
    expect(await postStatus('target')).toBe('flagged');
    expect(await flagAudits('target')).toBe(1);
  });

  it('a repeat report keeps the first reason', async () => {
    await call('POST', '/api/v1/community/posts/target/report', 'reporter-solo', IP_A, { reason: 'first' });
    await call('POST', '/api/v1/community/posts/target/report', 'reporter-solo', IP_A, { reason: 'second' });
    const row = await DB.prepare("SELECT reason FROM community_reports WHERE post_id = 'target'").first<{ reason: string }>();
    expect(row?.reason).toBe('first');
  });
});
