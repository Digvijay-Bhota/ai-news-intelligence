/// <reference types="vite/client" />
/**
 * rate_limit_logs pruning against a real local D1 binding (Miniflare): the
 * DELETE itself, that rate limiting is unaffected, and the end-of-run hook.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see source-initialization.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { checkPublicRateLimit, pruneRateLimitLogs } from '../src/utils/rate-limiter';
import { runPipeline } from '../src/tasks/orchestrator';
import { createMockEnv } from './setup';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

async function reset(): Promise<void> {
  for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
  await DB.prepare('DELETE FROM rate_limit_logs').run();
  await DB.prepare('UPDATE sources SET active = 0').run();
}

async function seed(n: number, windowStart: number, prefix: string): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < n; i++) {
    stmts.push(DB.prepare('INSERT INTO rate_limit_logs (identifier, endpoint, window_start, request_count) VALUES (?1, ?2, ?3, 1)')
      .bind(`${prefix}-${i}`, '/api/v1/events', windowStart - (i % 50) * 60));
  }
  for (let i = 0; i < stmts.length; i += 100) await DB.batch(stmts.slice(i, i + 100));
}

const total = async () => (await DB.prepare('SELECT COUNT(*) AS n FROM rate_limit_logs').first<{ n: number }>())!.n;

describe('pruneRateLimitLogs (real D1)', () => {
  beforeEach(reset);
  afterEach(() => vi.restoreAllMocks());

  it('deletes at most 2000 expired rows per call, oldest first, and keeps recent rows', async () => {
    await seed(2500, NOW - 2 * DAY, 'old');
    await seed(30, NOW - 3600, 'recent');
    const env = createMockEnv({});

    expect(await pruneRateLimitLogs(DB, env, NOW)).toBe(2000);
    expect(await total()).toBe(530);
    expect(await pruneRateLimitLogs(DB, env, NOW)).toBe(500);
    expect(await total()).toBe(30);
    expect(await pruneRateLimitLogs(DB, env, NOW)).toBe(0);
    expect(await total()).toBe(30);
  });

  it('keeps a row exactly at the cutoff and everything inside 24h', async () => {
    await seed(1, NOW - DAY, 'edge');          // window_start == cutoff: not older, kept
    await seed(1, NOW - DAY - 1, 'just-over'); // older: deleted
    await pruneRateLimitLogs(DB, createMockEnv({}), NOW);
    const left = await DB.prepare('SELECT identifier FROM rate_limit_logs').all<{ identifier: string }>();
    expect(left.results.map((r) => r.identifier)).toEqual(['edge-0']);
  });

  it('does not change a rate-limit decision: counts come from the current window row only', async () => {
    const env = createMockEnv({ DB, PUBLIC_RATE_LIMIT_MAX_REQUESTS: '3' });
    const req = new Request('http://localhost/x', { headers: { 'CF-Connecting-IP': '198.51.100.4' } });
    await DB.prepare('INSERT INTO rate_limit_logs (identifier, endpoint, window_start, request_count) VALUES (?1, ?2, ?3, 99)')
      .bind('198.51.100.4', '/e', NOW - 3 * DAY).run();
    const before = [await checkPublicRateLimit(req, '/e', env), await checkPublicRateLimit(req, '/e', env)].map((r) => r.remaining);
    await pruneRateLimitLogs(DB, env, NOW);
    const after = await checkPublicRateLimit(req, '/e', env);
    expect(before).toEqual([2, 1]);
    expect(after.remaining).toBe(0); // third hit of the window, same as without the old row
    await expect(checkPublicRateLimit(req, '/e', env)).rejects.toThrow(/Rate limit exceeded/);
  });
});

describe('end-of-run prune', () => {
  beforeEach(async () => {
    await reset();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<rss><channel></channel></rss>', { status: 200 })));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  async function lastRun() {
    const row = await DB.prepare("SELECT status, result FROM pipeline_jobs WHERE job_type = 'pipeline-run' ORDER BY id DESC LIMIT 1").first<any>();
    return { status: row.status as string, summary: JSON.parse(row.result) };
  }

  it('prunes expired rows once per run and counts the statement', async () => {
    await seed(2100, NOW - 3 * DAY, 'old');
    const base = createMockEnv({ DB });
    await runPipeline(base);
    const first = await lastRun();
    expect(first.status).toBe('completed');
    expect(await total()).toBe(100); // 2100 - 2000 in one run

    await reset();
    await runPipeline(base);
    const withoutRows = await lastRun();
    // The prune statement is in both counts; the table content does not change the count.
    expect(first.summary.d1_queries).toBe(withoutRows.summary.d1_queries);
    expect(first.summary.d1_queries).toBeGreaterThan(0);
  });

  it('a failing prune never fails the run', async () => {
    const failing = new Proxy(DB, {
      get(t, k) {
        if (k === 'prepare') {
          return (sql: string) => {
            if (sql.includes('DELETE FROM rate_limit_logs')) throw new Error('D1 unavailable');
            return t.prepare(sql);
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(runPipeline(createMockEnv({ DB: failing as D1Database }))).resolves.toBeUndefined();
    expect((await lastRun()).status).toBe('completed');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('rate_limit_prune_failed'))).toBe(true);
  });
});
