/// <reference types="vite/client" />
/**
 * Reactions on stories and community posts: PUT/DELETE /api/v1/reactions (set, change, remove,
 * closed set, 60 writes an hour, new visitors), GET /api/v1/reactions/mine, and the public
 * counts, which come from KV only (written by the hourly precompute). Runs against an isolated
 * local D1 (Miniflare) with the real schema. See pipeline-e2e.test.ts for why
 * `cloudflare:test-internal` is imported.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-e2e.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import migrationSql from '../../d1/migrations/0019_reactions.sql?raw';
import { route } from '../src/router';
import { generateHmac } from '../src/utils/hmac';
import {
  REACTION_COUNTS_KEY,
  REACTION_COUNTS_SQL,
  precomputeReactionCounts,
  type ReactionCountsValue,
} from '../src/utils/reactions';
import { EVENTS_PRECOMPUTE_INTERNAL_CAP } from '../src/utils/events-cache';
import { createMockEnv, createMockKVNamespace } from './setup';
import type { Env } from '../src/types';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;
const IP_A = '198.51.100.20';
const IP_B = '198.51.100.21';
const NOW = 1_800_000_000;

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
let cache: KVNamespace;
let seq = 0;

/** Signed request from a visitor id and client IP, as the frontend BFF sends it. The signed path is pathname + query. */
async function call(
  method: string,
  path: string,
  userId: string | null,
  ip: string,
  body?: unknown,
  query = ''
): Promise<Response> {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const headers: Record<string, string> = { 'CF-Connecting-IP': ip };
  if (text) headers['Content-Type'] = 'application/json';
  if (userId) {
    const ts = Math.floor(Date.now() / 1000);
    const nonce = `rx-nonce-${ts}-${++seq}`;
    headers['X-HMAC-Signature'] = await generateHmac({ method, path: path + query, timestamp: ts, nonce, body: text, userId }, env.HMAC_SECRET);
    headers['X-Nonce'] = nonce;
    headers['X-Timestamp'] = String(ts);
    headers['X-Authenticated-User-Id'] = userId;
  }
  return route(new Request(`http://localhost${path}${query}`, { method, headers, body: text || undefined }), env);
}

const put = (user: string | null, body: unknown, ip = IP_A) => call('PUT', '/api/v1/reactions', user, ip, body);
const del = (user: string | null, body: unknown, ip = IP_A) => call('DELETE', '/api/v1/reactions', user, ip, body);
const mine = (user: string | null, targets: string, ip = IP_A) =>
  call('GET', '/api/v1/reactions/mine', user, ip, undefined, `?targets=${encodeURIComponent(targets)}`);
const counts = (targets: string, ip = IP_A) =>
  call('GET', '/api/v1/reactions/counts', null, ip, undefined, `?targets=${encodeURIComponent(targets)}`);

const story = (reaction: string, id = 'story-one') => ({ target_type: 'story', target_id: id, reaction });
const postR = (reaction: string, id = 'post-a') => ({ target_type: 'post', target_id: id, reaction });

const rows = () =>
  DB.prepare('SELECT target_type, target_id, user_id, reaction, created_at, updated_at FROM reactions ORDER BY target_type, target_id, user_id')
    .all<{ target_type: string; target_id: string; user_id: string; reaction: string; created_at: number; updated_at: number }>()
    .then((r) => r.results ?? []);
const userExists = (id: string) => DB.prepare('SELECT 1 AS ok FROM users WHERE id = ?1').bind(id).first().then(Boolean);

async function seedUser(id: string): Promise<void> {
  await DB.prepare('INSERT OR IGNORE INTO users (id, created_at, last_active_at, acknowledged_through) VALUES (?1, 1760000000, 1760000000, 1760000000)').bind(id).run();
}

async function seedReaction(type: string, id: string, user: string, reaction: string): Promise<void> {
  await seedUser(user);
  await DB.prepare('INSERT INTO reactions (target_type, target_id, user_id, reaction) VALUES (?1, ?2, ?3, ?4)').bind(type, id, user, reaction).run();
}

async function readKvCounts(): Promise<ReactionCountsValue | null> {
  const raw = await cache.get(REACTION_COUNTS_KEY);
  return raw ? (JSON.parse(raw) as ReactionCountsValue) : null;
}

describe('reactions (local D1)', () => {
  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    for (const table of ['reactions', 'community_posts', 'events', 'rate_limit_logs', 'users']) {
      await DB.prepare(`DELETE FROM ${table}`).run();
    }
    await seedUser('author');
    for (const [id, hash] of [[1, 'story-one'], [2, 'story-two'], [3, 'story-unlisted']] as const) {
      await DB.prepare("INSERT INTO events (id, event_hash, title, severity, started_at) VALUES (?1, ?2, 'Event', 'medium', 1760000000)").bind(id, hash).run();
    }
    for (const [id, eventId, status] of [
      ['post-a', 1, 'active'],
      ['post-b', 1, 'flagged'],
      ['post-hidden', 1, 'hidden'],
      ['post-other', 3, 'active'],
    ] as const) {
      await DB.prepare("INSERT INTO community_posts (id, event_id, user_id, body, status) VALUES (?1, ?2, 'author', 'Seed post', ?3)").bind(id, eventId, status).run();
    }
    cache = createMockKVNamespace();
    env = createMockEnv({ DB, CACHE: cache });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('migration 0019 creates exactly the table in schema.sql and is safe to re-run', async () => {
    const tableSql = () => DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'reactions'").first<{ sql: string }>().then((r) => r?.sql);
    const fromSchema = await tableSql();
    expect(fromSchema).toContain('WITHOUT ROWID');
    await DB.prepare('DROP TABLE reactions').run();
    for (let run = 0; run < 2; run++) for (const stmt of splitSql(migrationSql)) await DB.prepare(stmt).run();
    expect(await tableSql()).toBe(fromSchema);
    expect((await put('visitor-1', story('insightful'))).status).toBe(200);
  });

  describe('PUT and DELETE /api/v1/reactions', () => {
    it('sets a story reaction and a post reaction (one row each)', async () => {
      const res = await put('visitor-1', story('insightful'));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, data: { target_type: 'story', target_id: 'story-one', reaction: 'insightful' } });
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');

      expect((await put('visitor-1', postR('like'))).status).toBe(200);
      expect((await put('visitor-1', postR('dislike', 'post-b'))).status).toBe(200); // flagged posts stay open
      expect((await rows()).map((r) => [r.target_type, r.target_id, r.user_id, r.reaction])).toEqual([
        ['post', 'post-a', 'visitor-1', 'like'],
        ['post', 'post-b', 'visitor-1', 'dislike'],
        ['story', 'story-one', 'visitor-1', 'insightful'],
      ]);
    });

    it('changes the reaction in place: still one row per (target, visitor); the same reaction again writes nothing', async () => {
      await put('visitor-1', story('insightful'));
      await DB.prepare('UPDATE reactions SET updated_at = 1000, created_at = 1000').run();

      expect((await put('visitor-1', story('insightful'))).status).toBe(200);
      expect((await rows())[0]).toMatchObject({ reaction: 'insightful', updated_at: 1000 }); // unchanged: no write

      expect((await put('visitor-1', story('skeptical'))).status).toBe(200);
      const after = await rows();
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ reaction: 'skeptical', created_at: 1000 });
      expect(after[0].updated_at).toBeGreaterThan(1000);

      // Two visitors on one target are two rows.
      await put('visitor-2', story('important'));
      expect(await rows()).toHaveLength(2);
    });

    it('removes the reaction; removing again, or one that never existed, is a 200 no-op that touches nobody else', async () => {
      await put('visitor-1', story('watching'));
      await put('visitor-2', story('watching'));

      const res = await del('visitor-1', { target_type: 'story', target_id: 'story-one' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, data: { target_type: 'story', target_id: 'story-one', reaction: null } });
      expect((await rows()).map((r) => r.user_id)).toEqual(['visitor-2']);

      expect((await del('visitor-1', { target_type: 'story', target_id: 'story-one' })).status).toBe(200);
      expect((await del('visitor-1', { target_type: 'post', target_id: 'never-reacted' })).status).toBe(200);
      expect((await rows()).map((r) => r.user_id)).toEqual(['visitor-2']);
    });

    it('rejects anything outside the closed sets with 400 and writes nothing', async () => {
      const bad: unknown[] = [
        story('love'),
        story('like'), // a post reaction on a story
        postR('insightful'), // a story reaction on a post
        story(''),
        { target_type: 'story', target_id: 'story-one' }, // no reaction
        { target_type: 'story', target_id: 'story-one', reaction: 7 },
        { target_type: 'comment', target_id: 'story-one', reaction: 'like' },
        { target_type: 'story', reaction: 'insightful' }, // no target_id
        { target_type: 'story', target_id: 'has spaces!', reaction: 'insightful' },
        { target_type: 'story', target_id: 'x'.repeat(129), reaction: 'insightful' },
        {},
        [],
        'not an object',
        '{broken json',
      ];
      for (const body of bad) {
        const res = await put('visitor-1', body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(((await res.json()) as { success: boolean }).success).toBe(false);
      }
      // DELETE validates the target the same way.
      for (const body of [{}, { target_type: 'comment', target_id: 'x' }, { target_type: 'story' }, { target_type: 'story', target_id: 'a b' }]) {
        expect((await del('visitor-1', body)).status, JSON.stringify(body)).toBe(400);
      }
      expect(await rows()).toHaveLength(0);
      expect(await userExists('visitor-1')).toBe(false); // validation fails before any write
    });

    it('the database enforces the closed set and the visitor foreign key too', async () => {
      await seedUser('v');
      const insert = (type: string, reaction: string, user = 'v') =>
        DB.prepare('INSERT INTO reactions (target_type, target_id, user_id, reaction) VALUES (?1, ?2, ?3, ?4)').bind(type, 't', user, reaction).run();
      await expect(insert('story', 'like')).rejects.toThrow();
      await expect(insert('post', 'insightful')).rejects.toThrow();
      await expect(insert('comment', 'like')).rejects.toThrow();
      await expect(insert('story', 'insightful', 'nobody')).rejects.toThrow(); // FK on users(id)
      await insert('story', 'insightful');
      await expect(insert('story', 'important')).rejects.toThrow(); // one row per (target, visitor)
    });

    it('strips tags from every string before validating, and never echoes input in an error', async () => {
      const res = await put('visitor-1', { target_type: '<b>story</b>', target_id: '<i>story-one</i>', reaction: '<script>x</script>insightful' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, data: { target_type: 'story', target_id: 'story-one', reaction: 'insightful' } });
      expect((await rows()).map((r) => [r.target_id, r.reaction])).toEqual([['story-one', 'insightful']]);

      const marker = 'ECHO-MARKER-<u>zzz</u>';
      const bad = await put('visitor-1', { target_type: 'story', target_id: 'story-one', reaction: marker });
      expect(bad.status).toBe(400);
      const text = await bad.text();
      expect(text).not.toContain('ECHO-MARKER');
      expect(text).not.toContain('<');
    });

    it('never logs request bodies', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
      const secret = 'BODY-SECRET-9f3a';
      await put('visitor-1', { target_type: 'story', target_id: `${secret}!!`, reaction: secret }); // 400
      await put('visitor-1', { target_type: 'story', target_id: 'no-such-story', reaction: 'insightful', note: secret }); // 404
      await put('visitor-1', `{"reaction":"${secret}`); // invalid JSON
      await put('visitor-1', { ...story('insightful'), note: secret }); // 200
      await del('visitor-1', { target_type: 'story', target_id: `${secret}!!` }); // 400
      const logged = spies.flatMap((s) => s.mock.calls).map((args) => args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' ')).join('\n');
      expect(logged).not.toContain(secret);
    });

    it('is signed like the other routes: no or a bad signature is rejected', async () => {
      expect((await put(null, story('insightful'))).status).toBe(401);
      expect((await del(null, { target_type: 'story', target_id: 'story-one' })).status).toBe(401);
      const forged = await route(new Request('http://localhost/api/v1/reactions', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json', 'CF-Connecting-IP': IP_A, 'X-HMAC-Signature': 'deadbeef',
          'X-Nonce': 'forged-1', 'X-Timestamp': String(Math.floor(Date.now() / 1000)), 'X-Authenticated-User-Id': 'visitor-1',
        },
        body: JSON.stringify(story('insightful')),
      }), env);
      expect([401, 403]).toContain(forged.status);
      expect(await rows()).toHaveLength(0);
    });

    it('404 for an unknown story or post, 403 for a hidden post; nothing is written', async () => {
      expect((await put('visitor-1', story('insightful', 'no-such-story'))).status).toBe(404);
      expect((await put('visitor-1', postR('like', 'no-such-post'))).status).toBe(404);
      expect((await put('visitor-1', postR('like', 'post-hidden'))).status).toBe(403);
      expect(await rows()).toHaveLength(0);
    });

    it('a brand-new visitor (no users row) can react: the row is created first, so the foreign key holds', async () => {
      expect(await userExists('fresh-visitor')).toBe(false);
      const res = await put('fresh-visitor', story('important'));
      expect(res.status).toBe(200);
      expect(await userExists('fresh-visitor')).toBe(true);
      expect((await rows()).map((r) => r.user_id)).toEqual(['fresh-visitor']);
      // An existing visitor keeps their row.
      const before = await DB.prepare('SELECT created_at FROM users WHERE id = ?1').bind('author').first<{ created_at: number }>();
      expect((await put('author', postR('like'))).status).toBe(200);
      const after = await DB.prepare('SELECT created_at FROM users WHERE id = ?1').bind('author').first<{ created_at: number }>();
      expect(after?.created_at).toBe(before?.created_at);
    });

    it('allows 60 writes an hour per client (PUT and DELETE together); the 61st is a 429 with Retry-After', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 60; i++) {
        const res = i % 2 === 0 ? await put('visitor-1', story('insightful')) : await del('visitor-1', { target_type: 'story', target_id: 'story-one' });
        statuses.push(res.status);
      }
      expect(statuses).toEqual(Array(60).fill(200));

      const blocked = await put('visitor-1', story('skeptical'));
      expect(blocked.status).toBe(429);
      const retryAfter = Number(blocked.headers.get('Retry-After'));
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(3600);
      expect(((await blocked.json()) as { success: boolean }).success).toBe(false);
      expect((await del('visitor-1', { target_type: 'story', target_id: 'story-one' })).status).toBe(429);
      expect(await rows()).toHaveLength(0); // the blocked PUT wrote nothing (the last allowed write was a DELETE)

      // Another client is unaffected; reads and the vote counter are separate.
      expect((await put('visitor-2', story('insightful'), IP_B)).status).toBe(200);
      expect((await call('PUT', '/api/v1/community/posts/post-a/vote', 'visitor-1', IP_A)).status).toBe(200);
      expect((await mine('visitor-1', 'story:story-one')).status).toBe(200);
      expect((await counts('story:story-one')).status).toBe(200);
    });
  });

  describe('GET /api/v1/reactions/mine', () => {
    it("returns only the visitor's own reactions on the requested targets, private and uncached", async () => {
      await put('visitor-1', story('insightful'));
      await put('visitor-1', postR('dislike'));
      await put('visitor-2', story('important'));
      await put('visitor-1', story('watching', 'story-two'));

      const res = await mine('visitor-1', 'story:story-one,post:post-a,post:post-b,story:story-unlisted');
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(await res.json()).toEqual({ success: true, data: { reactions: { 'story:story-one': 'insightful', 'post:post-a': 'dislike' } } });

      const other = await mine('visitor-2', 'story:story-one,story:story-two');
      expect(((await other.json()) as { data: unknown }).data).toEqual({ reactions: { 'story:story-one': 'important' } });
    });

    it('caps targets at 50, ignores duplicates, and rejects malformed targets', async () => {
      const ids = (n: number) => Array.from({ length: n }, (_, i) => `story:s${i}`);
      expect((await mine('visitor-1', ids(50).join(','))).status).toBe(200);
      expect((await mine('visitor-1', ids(51).join(','))).status).toBe(400);
      expect((await mine('visitor-1', [...ids(50), ...ids(50)].join(','))).status).toBe(200); // 50 distinct
      for (const bad of ['', 'story-one', 'comment:x', 'story:', 'story:a b', 'story:x,,post:y']) {
        expect((await mine('visitor-1', bad)).status, bad).toBe(400);
      }
      expect((await call('GET', '/api/v1/reactions/mine', 'visitor-1', IP_A)).status).toBe(400); // no targets at all
      expect((await mine(null, 'story:story-one')).status).toBe(401);
    });
  });

  describe('GET /api/v1/reactions/counts (KV only)', () => {
    /** An env whose D1 throws if anything touches it. */
    function noD1Env(): { env: Env; touched: () => number } {
      let touched = 0;
      const trap = new Proxy({}, { get() { touched++; throw new Error('D1 must not be used by the public counts route'); } }) as D1Database;
      return { env: createMockEnv({ DB: trap, CACHE: cache }), touched: () => touched };
    }

    it('serves counts from the KV value with no D1 access, filling zeros for everything else', async () => {
      const value: ReactionCountsValue = {
        generated_at: NOW,
        counts: { 'story:story-one': { insightful: 3, skeptical: 1 }, 'post:post-a': { like: 2 } },
      };
      await cache.put(REACTION_COUNTS_KEY, JSON.stringify(value));
      const d1 = noD1Env();
      env = d1.env;

      const res = await counts('story:story-one,post:post-a,story:story-two,post:post-b');
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('public, s-maxage=60');
      expect(await res.json()).toEqual({
        success: true,
        data: {
          counts: {
            'story:story-one': { insightful: 3, important: 0, watching: 0, skeptical: 1 },
            'post:post-a': { like: 2, dislike: 0 },
            'story:story-two': { insightful: 0, important: 0, watching: 0, skeptical: 0 },
            'post:post-b': { like: 0, dislike: 0 },
          },
          generated_at: NOW,
        },
      });
      expect(d1.touched()).toBe(0);
    });

    it('a missing key returns zero counts (generated_at null), never a D1 query', async () => {
      const d1 = noD1Env();
      env = d1.env;
      // Reactions exist in D1, but the request must not look at them.
      await seedReaction('story', 'story-one', 'someone', 'insightful');

      const res = await counts('story:story-one,post:post-a');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        data: {
          counts: {
            'story:story-one': { insightful: 0, important: 0, watching: 0, skeptical: 0 },
            'post:post-a': { like: 0, dislike: 0 },
          },
          generated_at: null,
        },
      });
      expect(d1.touched()).toBe(0);
    });

    it('an unreadable KV value, or a KV failure, is also zeros; bad requests are 400 and still touch no D1', async () => {
      const d1 = noD1Env();
      env = d1.env;
      await cache.put(REACTION_COUNTS_KEY, '{not json');
      expect(((await (await counts('story:story-one')).json()) as { data: { generated_at: unknown } }).data.generated_at).toBeNull();
      vi.spyOn(cache, 'get').mockRejectedValue(new Error('KV unavailable'));
      expect((await counts('story:story-one')).status).toBe(200);
      const many = Array.from({ length: 101 }, (_, i) => `story:s${i}`).join(',');
      expect((await counts(many)).status).toBe(400);
      expect((await counts('story:ok,nope')).status).toBe(400);
      expect(d1.touched()).toBe(0);
    });
  });

  describe('hourly precompute (precomputeReactionCounts)', () => {
    async function seedReactions(): Promise<void> {
      for (const [user, reaction] of [['u1', 'insightful'], ['u2', 'insightful'], ['u3', 'skeptical']]) await seedReaction('story', 'story-one', user, reaction);
      await seedReaction('story', 'story-unlisted', 'u1', 'important');
      for (const [user, reaction] of [['u1', 'like'], ['u2', 'like'], ['u3', 'dislike']]) await seedReaction('post', 'post-a', user, reaction);
      await seedReaction('post', 'post-b', 'u1', 'like'); // flagged: still visible
      await seedReaction('post', 'post-hidden', 'u1', 'like'); // hidden: not counted
      await seedReaction('post', 'post-other', 'u1', 'like'); // post of an event that is not listed
    }

    it('writes one KV value with the counts of the listed events and their visible posts only', async () => {
      await seedReactions();
      const put = vi.spyOn(cache, 'put');

      const result = await precomputeReactionCounts(env, NOW, 100, ['story-one', 'story-two']);
      expect(result).toEqual({ stories: 1, posts: 2, written: true, truncated: false, skipped: null });
      expect(put).toHaveBeenCalledTimes(1);
      expect(put.mock.calls[0][0]).toBe(REACTION_COUNTS_KEY);
      expect(await readKvCounts()).toEqual({
        generated_at: NOW,
        counts: {
          'story:story-one': { insightful: 2, skeptical: 1 },
          'post:post-a': { like: 2, dislike: 1 },
          'post:post-b': { like: 1 },
        },
      });

      // The public route then serves exactly this.
      const res = await counts('story:story-one,story:story-unlisted,post:post-a,post:post-hidden');
      expect(((await res.json()) as { data: { counts: unknown } }).data.counts).toEqual({
        'story:story-one': { insightful: 2, important: 0, watching: 0, skeptical: 1 },
        'story:story-unlisted': { insightful: 0, important: 0, watching: 0, skeptical: 0 },
        'post:post-a': { like: 2, dislike: 1 },
        'post:post-hidden': { like: 0, dislike: 0 },
      });
    });

    it('is one D1 statement that reads only the listed events\' reactions, however many others exist', async () => {
      for (let i = 0; i < 300; i++) await seedReaction('story', `other-story-${i % 30}`, `bulk-${i}`, 'insightful');
      await seedReaction('story', 'story-one', 'u1', 'insightful');

      const res = await DB.prepare(REACTION_COUNTS_SQL).bind(JSON.stringify(['story-one']), 10).all();
      expect(res.results).toEqual([{ target_type: 'story', target_id: 'story-one', reaction: 'insightful', n: 1 }]);
      const rowsRead = (res.meta as { rows_read?: number }).rows_read;
      if (typeof rowsRead === 'number') expect(rowsRead).toBeLessThan(60); // not the ~300 bulk rows
    });

    it('does nothing (no D1, no KV) when no event is listed, or when the run budget is spent', async () => {
      const d1 = createMockEnv({ DB: new Proxy({}, { get() { throw new Error('D1 touched'); } }) as D1Database, CACHE: cache });
      const put = vi.spyOn(cache, 'put');
      expect(await precomputeReactionCounts(d1, NOW, 0, null)).toMatchObject({ written: false, skipped: 'no_events' });
      expect(await precomputeReactionCounts(d1, NOW, 0, [])).toMatchObject({ written: false, skipped: 'no_events' });
      expect(await precomputeReactionCounts(d1, NOW, EVENTS_PRECOMPUTE_INTERNAL_CAP - 1, ['story-one'])).toMatchObject({ written: false, skipped: 'budget' });
      expect(put).not.toHaveBeenCalled();
      // Exactly 2 operations (1 D1 + 1 KV) still fit under the cap.
      expect(await precomputeReactionCounts(env, NOW, EVENTS_PRECOMPUTE_INTERNAL_CAP - 2, ['story-one'])).toMatchObject({ written: true, skipped: null });
    });
  });
});
