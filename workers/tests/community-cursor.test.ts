/// <reference types="vite/client" />
/**
 * Community discussion cursor pagination and strict validation (local D1).
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-e2e.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { route } from '../src/router';
import { createMockEnv } from './setup';
import type { ApiResponse, Env } from '../src/types';

const bindings = workerEnv as unknown as { DB: D1Database; CACHE: KVNamespace };
const DB = bindings.DB;
const EVENT_HASH = 'community-cursor-event';
const USER_ID = 'cursor-user-1';

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

describe('Community cursor validation & pagination (local D1)', () => {
  let env: Env;

  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('INSERT INTO users (id) VALUES (?1)').bind(USER_ID).run();
    await DB.prepare(
      "INSERT INTO events (id, event_hash, title, severity, started_at) VALUES (1, ?1, 'Cursor Event', 'medium', 1760000000)",
    )
      .bind(EVENT_HASH)
      .run();
    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  it('paginates deterministically using valid opaque <created_at>_<id> cursors', async () => {
    // Seed 52 posts: 2 share created_at = 1760000000 to cover tie-breaking, plus 50 newer posts.
    for (let i = 1; i <= 50; i++) {
      const id = `550e8400-e29b-41d4-a716-${String(i).padStart(12, '0')}`;
      await DB.prepare(
        `INSERT INTO community_posts (id, event_id, user_id, parent_id, body, status, created_at, updated_at)
         VALUES (?1, 1, ?2, NULL, ?3, 'active', ?4, ?4)`,
      )
        .bind(id, USER_ID, `Post ${i}`, 1760000100 + i)
        .run();
    }
    for (const [id, body] of [
      ['post-b', 'Tie B'],
      ['post-a', 'Tie A'],
    ]) {
      await DB.prepare(
        `INSERT INTO community_posts (id, event_id, user_id, parent_id, body, status, created_at, updated_at)
         VALUES (?1, 1, ?2, NULL, ?3, 'active', 1760000000, 1760000000)`,
      )
        .bind(id, USER_ID, body)
        .run();
    }

    const page1Res = await route(
      new Request(`http://localhost/api/v1/events/${EVENT_HASH}/community`, { method: 'GET' }),
      env,
    );
    expect(page1Res.status).toBe(200);
    const page1 = ((await page1Res.json()) as ApiResponse<any>).data;
    expect(page1.items).toHaveLength(50);
    expect(page1.next_cursor).toBe('1760000101_550e8400-e29b-41d4-a716-000000000001');

    const page2Res = await route(
      new Request(
        `http://localhost/api/v1/events/${EVENT_HASH}/community?cursor=${encodeURIComponent(page1.next_cursor)}`,
        { method: 'GET' },
      ),
      env,
    );
    expect(page2Res.status).toBe(200);
    const page2 = ((await page2Res.json()) as ApiResponse<any>).data;
    expect(page2.items.map((p: any) => p.id)).toEqual(['post-b', 'post-a']);
    expect(page2.next_cursor).toBeNull();

    // Tie-breaking mid-timestamp cursor (ORDER BY created_at DESC, id DESC)
    const tieRes = await route(
      new Request(`http://localhost/api/v1/events/${EVENT_HASH}/community?cursor=1760000000_post-b`, {
        method: 'GET',
      }),
      env,
    );
    expect(tieRes.status).toBe(200);
    const tieData = ((await tieRes.json()) as ApiResponse<any>).data;
    expect(tieData.items.map((p: any) => p.id)).toEqual(['post-a']);
  });

  it('rejects malformed, empty, negative, extra-part, repeated, and unsafe cursors with JSON 400', async () => {
    const badQueries = [
      'cursor=12abc_5',
      'cursor=abc',
      'cursor=',
      'cursor=-1_5',
      'cursor=1_',
      'cursor=_5',
      'cursor=9007199254740993_5',
      `cursor=${'9'.repeat(400)}_5`,
      'cursor=100_5_extra',
      'cursor=100_post-1_2',
      'cursor=%2B100_5',
      'cursor=+100_5',
      'cursor=1.5_5',
      'cursor=100_bad%20id',
      'cursor=1760000100_a&cursor=1760000000_b',
    ];

    for (const query of badQueries) {
      const res = await route(
        new Request(`http://localhost/api/v1/events/${EVENT_HASH}/community?${query}`, { method: 'GET' }),
        env,
      );
      expect(res.status, `expected 400 for ?${query}`).toBe(400);
      expect(res.headers.get('content-type')).toContain('application/json');
      const json = (await res.json()) as ApiResponse<unknown>;
      expect(json.success).toBe(false);
      expect(typeof json.error).toBe('string');
    }
  });
});
