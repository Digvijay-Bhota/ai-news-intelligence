/// <reference types="vite/client" />
/**
 * Source reliability: the per-source circuit breaker, feed request timing and
 * timeout, run-health warnings in pipeline_jobs, and last_fetched_at on
 * GET /api/v1/sources. Pipeline and API cases run against a real local D1
 * binding (Miniflare); see source-initialization.test.ts for why
 * `cloudflare:test-internal` is used.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see header comment)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { fetchAndIngest, SOURCE_FETCH_TIMEOUT_MS, type FetchTiming } from '../src/tasks/fetcher';
import { runPipeline } from '../src/tasks/orchestrator';
import * as processorModule from '../src/tasks/processor';
import { route } from '../src/router';
import {
  sourceBreakerBackoffSeconds,
  sourceBreakerDecision,
  SOURCE_BREAKER_BASE_BACKOFF_SECONDS,
  SOURCE_BREAKER_FAILURE_THRESHOLD,
  SOURCE_BREAKER_GRACE_SECONDS,
  SOURCE_BREAKER_MAX_BACKOFF_SECONDS,
} from '../src/tasks/source-breaker';
import { createMockEnv, createMockKVNamespace } from './setup';
import type { Source } from '../src/types';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;
const FEED_A = 'https://feeds.example.test/a.xml';
const FEED_B = 'https://feeds.example.test/b.xml';
const NOW = () => Math.floor(Date.now() / 1000);

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

function rss(guid: string, title: string): string {
  return `<rss version="2.0"><channel><item><title>${title}</title><link>https://news.example.test/${guid}/</link><guid>${guid}</guid></item></channel></rss>`;
}

const fetchedUrls: string[] = [];

/** Serves each feed URL with a body, an HTTP error status, or 'hang' (never answers). */
function serveFeeds(feeds: Record<string, string | number>): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchedUrls.push(url);
    const feed = feeds[url];
    if (feed === 'hang') return new Promise<Response>(() => {});
    if (typeof feed === 'number') return new Response('unavailable', { status: feed, statusText: 'Forbidden' });
    if (typeof feed === 'string') return new Response(feed, { status: 200 });
    throw new Error(`Unexpected outbound fetch in test: ${url}`);
  }));
}

async function addSource(name: string, feedUrl: string | null, active = 1): Promise<Source> {
  return (await DB.prepare(
    `INSERT INTO sources (name, feed_url, base_url, source_type, active)
     VALUES (?1, ?2, 'https://news.example.test', 'rss', ?3) RETURNING *`
  ).bind(name, feedUrl, active).first<Source>())!;
}

async function setHealth(sourceId: number, h: {
  status: string; last_success_at?: number | null; last_failure_at?: number | null;
  consecutive_failures: number; error_message?: string | null; response_time_ms?: number | null; checked_at?: number;
}): Promise<void> {
  await DB.prepare(
    `INSERT INTO source_health (source_id, status, last_success_at, last_failure_at, consecutive_failures, error_message, response_time_ms, checked_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
  ).bind(
    sourceId, h.status, h.last_success_at ?? null, h.last_failure_at ?? null, h.consecutive_failures,
    h.error_message ?? null, h.response_time_ms ?? null, h.checked_at ?? 1000,
  ).run();
}

async function health(sourceId: number): Promise<any> {
  return DB.prepare('SELECT * FROM source_health WHERE source_id = ?1').bind(sourceId).first<any>();
}

async function latestRun(): Promise<{ row: any; summary: any }> {
  const row = await DB.prepare(
    "SELECT * FROM pipeline_jobs WHERE job_type = 'pipeline-run' ORDER BY id DESC LIMIT 1"
  ).first<any>();
  return { row, summary: row?.result ? JSON.parse(row.result) : null };
}

describe('source circuit breaker: decision and backoff', () => {
  const down = (consecutive_failures: number, last_failure_at: number | null) =>
    ({ status: 'down', consecutive_failures, last_failure_at });

  it('uses the documented constants', () => {
    expect(SOURCE_BREAKER_FAILURE_THRESHOLD).toBe(3);
    expect(SOURCE_BREAKER_BASE_BACKOFF_SECONDS).toBe(15 * 60);
    expect(SOURCE_BREAKER_MAX_BACKOFF_SECONDS).toBe(6 * 60 * 60);
    expect(SOURCE_BREAKER_GRACE_SECONDS).toBe(5 * 60);
    expect(SOURCE_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it('doubles the backoff from 15 min per failure and caps it at 6 h', () => {
    expect([3, 4, 5, 6, 7, 8, 9, 669, 1e9].map(sourceBreakerBackoffSeconds)).toEqual([
      900, 1800, 3600, 7200, 14400, 21600, 21600, 21600, 21600,
    ]);
  });

  it('stays closed for missing health, healthy or unconfigured sources, and below the threshold', () => {
    const now = 2_000_000_000;
    expect(sourceBreakerDecision(null, now)).toEqual({ state: 'closed' });
    expect(sourceBreakerDecision({ status: 'healthy', consecutive_failures: 0, last_failure_at: now - 10 }, now)).toEqual({ state: 'closed' });
    expect(sourceBreakerDecision({ status: 'unconfigured', consecutive_failures: 50, last_failure_at: now - 10 }, now)).toEqual({ state: 'closed' });
    expect(sourceBreakerDecision(down(2, now - 10), now)).toEqual({ state: 'closed' });
  });

  it('opens at the threshold and allows one probe once the backoff (less the grace) has passed', () => {
    const lf = 2_000_000_000;
    expect(sourceBreakerDecision(down(3, lf), lf + 60)).toEqual({ state: 'open', next_probe_at: lf + 900 });
    expect(sourceBreakerDecision(down(3, lf), lf + 900 - SOURCE_BREAKER_GRACE_SECONDS - 1)).toEqual({ state: 'open', next_probe_at: lf + 900 });
    expect(sourceBreakerDecision(down(3, lf), lf + 900 - SOURCE_BREAKER_GRACE_SECONDS)).toEqual({ state: 'probe' });
    // Hourly cron: failure recorded at :00:15, next run at :00:07 an hour later still probes after 5 failures (1 h backoff).
    expect(sourceBreakerDecision(down(5, lf + 15), lf + 3600 + 7)).toEqual({ state: 'probe' });
    // 6 failures (2 h): the next hourly run is skipped, the one after probes.
    expect(sourceBreakerDecision(down(6, lf + 15), lf + 3600 + 7).state).toBe('open');
    expect(sourceBreakerDecision(down(6, lf + 15), lf + 7200 + 7)).toEqual({ state: 'probe' });
  });

  it('never skips a failing source for longer than the cap, whatever its failure count', () => {
    const lf = 2_000_000_000;
    for (let failures = SOURCE_BREAKER_FAILURE_THRESHOLD; failures <= 2000; failures++) {
      expect(sourceBreakerDecision(down(failures, lf), lf + SOURCE_BREAKER_MAX_BACKOFF_SECONDS).state).toBe('probe');
    }
    expect(sourceBreakerDecision(down(669, lf), lf + 3 * 3600)).toEqual({ state: 'open', next_probe_at: lf + 21600 });
  });

  it('probes when the failure time is missing or in the future rather than holding the breaker open', () => {
    const now = 2_000_000_000;
    expect(sourceBreakerDecision(down(10, null), now)).toEqual({ state: 'probe' });
    expect(sourceBreakerDecision(down(10, now + 86400 * 365), now)).toEqual({ state: 'probe' });
  });
});

describe('feed request timing and timeout', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('a hanging feed request fails after the timeout and reports its duration', async () => {
    serveFeeds({ [FEED_A]: 'hang' });
    const timing: FetchTiming = { response_time_ms: null };
    const source = { id: 1, name: 'Hang', feed_url: FEED_A } as Source;
    await expect(fetchAndIngest(createMockEnv({ DB }), source, { timing, timeoutMs: 50 }))
      .rejects.toThrow(`Timed out fetching ${FEED_A} after 50 ms`);
    expect(timing.response_time_ms).toBeGreaterThanOrEqual(0);
  });

  it('an HTTP error keeps the existing error text and still records the duration', async () => {
    serveFeeds({ [FEED_A]: 403 });
    const timing: FetchTiming = { response_time_ms: null };
    await expect(fetchAndIngest(createMockEnv({ DB }), { id: 1, name: 'X', feed_url: FEED_A } as Source, { timing }))
      .rejects.toThrow(`Failed to fetch ${FEED_A}: Forbidden`);
    expect(typeof timing.response_time_ms).toBe('number');
  });
});

describe('pipeline runs with the circuit breaker (local D1)', () => {
  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('UPDATE sources SET active = 0').run(); // keep seeded sources out
    vi.spyOn(processorModule, 'processArticle').mockResolvedValue(undefined);
    fetchedUrls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips a source whose breaker is open, leaves its health untouched, and still ingests the others', async () => {
    const broken = await addSource('Broken', FEED_A);
    const working = await addSource('Working', FEED_B);
    const lastFailure = NOW() - 60;
    await setHealth(broken.id, {
      status: 'down', last_success_at: 500, last_failure_at: lastFailure, consecutive_failures: 5,
      error_message: 'Failed to fetch https://feeds.example.test/a.xml: Forbidden', response_time_ms: 42, checked_at: lastFailure,
    });
    serveFeeds({ [FEED_A]: 403, [FEED_B]: rss('w-1', 'Working story') });
    const before = await health(broken.id);

    await runPipeline(createMockEnv({ DB }));

    expect(fetchedUrls).toEqual([FEED_B]);
    expect(await health(broken.id)).toEqual(before);
    const { row, summary } = await latestRun();
    expect(row.status).toBe('completed');
    expect(row.error_message).toBeNull();
    expect(summary.sources.find((s: any) => s.id === broken.id)).toEqual({
      id: broken.id, name: 'Broken', outcome: 'down', parsed: null, inserted: null, held_back: null, newest_published_at: null,
      error: 'Failed to fetch https://feeds.example.test/a.xml: Forbidden',
    });
    expect(summary.sources.find((s: any) => s.id === working.id)).toMatchObject({ outcome: 'healthy', parsed: 1, inserted: 1 });
    expect(summary.warnings).toEqual([{
      source_id: broken.id, name: 'Broken', reason: 'circuit_open',
      error: 'Failed to fetch https://feeds.example.test/a.xml: Forbidden',
      consecutive_failures: 5, next_probe_at: lastFailure + 3600,
    }]);
  });

  it('a successful probe after the backoff closes the breaker at once and records the response time', async () => {
    const src = await addSource('Recovering', FEED_A);
    await setHealth(src.id, { status: 'down', last_success_at: 500, last_failure_at: NOW() - 2 * 3600, consecutive_failures: 5, error_message: 'old error' });
    serveFeeds({ [FEED_A]: rss('r-1', 'Back again') });
    const before = NOW();

    await runPipeline(createMockEnv({ DB }));

    expect(fetchedUrls).toEqual([FEED_A]);
    const h = await health(src.id);
    expect(h).toMatchObject({ status: 'healthy', consecutive_failures: 0, error_message: null });
    expect(h.last_success_at).toBeGreaterThanOrEqual(before);
    expect(typeof h.response_time_ms).toBe('number');
    expect(h.response_time_ms).toBeGreaterThanOrEqual(0);
    const { row, summary } = await latestRun();
    expect(row.status).toBe('completed');
    expect(summary.warnings).toEqual([]);
    expect(sourceBreakerDecision(h, NOW())).toEqual({ state: 'closed' });
  });

  it('a failed probe adds a failure, doubles the backoff, and the next run skips the source', async () => {
    const src = await addSource('Still broken', FEED_A);
    await setHealth(src.id, { status: 'down', last_success_at: 500, last_failure_at: NOW() - 2 * 3600, consecutive_failures: 5 });
    serveFeeds({ [FEED_A]: 403 });

    await runPipeline(createMockEnv({ DB }));
    expect(fetchedUrls).toEqual([FEED_A]);
    const h = await health(src.id);
    expect(h).toMatchObject({ status: 'down', last_success_at: 500, consecutive_failures: 6 });
    expect(h.error_message).toBe(`Failed to fetch ${FEED_A}: Forbidden`);
    expect(typeof h.response_time_ms).toBe('number');
    let { row, summary } = await latestRun();
    expect(row.status).toBe('completed');
    expect(summary.warnings).toEqual([{
      source_id: src.id, name: 'Still broken', reason: 'fetch_failed',
      error: `Failed to fetch ${FEED_A}: Forbidden`, consecutive_failures: 6, next_probe_at: null,
    }]);

    fetchedUrls.length = 0;
    await runPipeline(createMockEnv({ DB }));
    expect(fetchedUrls).toEqual([]);
    ({ row, summary } = await latestRun());
    expect(summary.warnings).toEqual([expect.objectContaining({
      reason: 'circuit_open', consecutive_failures: 6, next_probe_at: h.last_failure_at + 7200,
    })]);
    expect(await health(src.id)).toEqual(h);
  });

  it('a hanging source times out and does not block the sources after it', async () => {
    const hanging = await addSource('A Hanging', FEED_A);
    const working = await addSource('B Working', FEED_B);
    serveFeeds({ [FEED_A]: 'hang', [FEED_B]: rss('w-2', 'Still ingested') });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const run = runPipeline(createMockEnv({ DB }));
    await vi.waitFor(() => expect(fetchedUrls).toContain(FEED_A));
    await vi.advanceTimersByTimeAsync(SOURCE_FETCH_TIMEOUT_MS);
    await run;

    expect(fetchedUrls).toEqual([FEED_A, FEED_B]);
    const { row, summary } = await latestRun();
    expect(row.status).toBe('completed');
    expect(summary.sources.find((s: any) => s.id === working.id)).toMatchObject({ outcome: 'healthy', inserted: 1 });
    expect(summary.warnings).toEqual([expect.objectContaining({
      source_id: hanging.id, reason: 'fetch_failed', error: `Timed out fetching ${FEED_A} after ${SOURCE_FETCH_TIMEOUT_MS} ms`, consecutive_failures: 1,
    })]);
    const h = await health(hanging.id);
    expect(h).toMatchObject({ status: 'down', consecutive_failures: 1 });
    // Only the timers are faked (not Date), so the stored duration is the real elapsed time.
    expect(h.response_time_ms).toBeGreaterThanOrEqual(0);
  });

  it('a run where every configured source succeeds has no warnings; an unconfigured source is not a warning and keeps its stored response time', async () => {
    const ok = await addSource('Fine', FEED_A);
    const unconfigured = await addSource('No Feed', null);
    await setHealth(unconfigured.id, { status: 'unconfigured', consecutive_failures: 0, response_time_ms: 123 });
    serveFeeds({ [FEED_A]: rss('f-1', 'Fine story') });

    await runPipeline(createMockEnv({ DB }));

    const { row, summary } = await latestRun();
    expect(row.status).toBe('completed');
    expect(summary.warnings).toEqual([]);
    expect((await health(ok.id)).response_time_ms).toBeGreaterThanOrEqual(0);
    expect(await health(unconfigured.id)).toMatchObject({ status: 'unconfigured', response_time_ms: 123 });
  });

  it('a run that fails partway is still failed, and keeps the warnings recorded before the failure', async () => {
    const broken = await addSource('Broken', FEED_A);
    serveFeeds({ [FEED_A]: 403 });
    const env = createMockEnv({ DB });
    const { DbClient } = await import('../src/db/client');
    vi.spyOn(DbClient.prototype, 'listArticles').mockRejectedValue(new Error('processing exploded'));

    await expect(runPipeline(env)).rejects.toThrow('processing exploded');

    const { row, summary } = await latestRun();
    expect(row.status).toBe('failed');
    expect(summary.failed_stage).toBe('processing');
    expect(summary.warnings).toEqual([expect.objectContaining({ source_id: broken.id, reason: 'fetch_failed' })]);
  });
});

describe('GET /api/v1/sources last_fetched_at (local D1)', () => {
  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('UPDATE sources SET active = 0').run();
  });

  async function getSources(): Promise<any[]> {
    const env = createMockEnv({ DB, CACHE: createMockKVNamespace() });
    const res = await route(new Request('http://localhost/api/v1/sources', { method: 'GET' }), env);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: any[] }).data;
  }

  it('reports the last successful fetch, never a failure time, and null when there has been no success', async () => {
    const healthy = await addSource('A Healthy', FEED_A);
    const downAfterSuccess = await addSource('B Down after success', FEED_B);
    const neverSucceeded = await addSource('C Never succeeded', 'https://feeds.example.test/c.xml');
    await addSource('D No health row', 'https://feeds.example.test/d.xml');
    await addSource('E Inactive', 'https://feeds.example.test/e.xml', 0);
    await setHealth(healthy.id, { status: 'healthy', last_success_at: 1_797_000_000, last_failure_at: 1_700_000_000, consecutive_failures: 0 });
    await setHealth(downAfterSuccess.id, { status: 'down', last_success_at: 1_790_000_000, last_failure_at: 1_797_000_000, consecutive_failures: 669 });
    await setHealth(neverSucceeded.id, { status: 'down', last_success_at: null, last_failure_at: 1_797_000_000, consecutive_failures: 2 });
    // The legacy column is never written by the pipeline and is not used.
    await DB.prepare('UPDATE sources SET last_fetched_at = 1 WHERE id = ?1').bind(neverSucceeded.id).run();

    const data = await getSources();

    expect(data.map((s) => [s.name, s.last_fetched_at])).toEqual([
      ['A Healthy', 1_797_000_000],
      ['B Down after success', 1_790_000_000],
      ['C Never succeeded', null],
      ['D No health row', null],
    ]);
  });

  it('keeps the response shape of the sources table', async () => {
    await addSource('Only', FEED_A);
    const [row] = await getSources();
    const columns = Object.keys((await DB.prepare('SELECT * FROM sources WHERE active = 1').first<any>())!);
    expect(Object.keys(row)).toEqual(columns);
  });
});
