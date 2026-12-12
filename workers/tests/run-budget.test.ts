/// <reference types="vite/client" />
/**
 * Per-run subrequest budget (src/tasks/run-budget.ts), the per-source cap on
 * new articles (fetcher.ts), and how a scheduled run uses both, against a real
 * local D1 binding (Miniflare). Every outbound request is a stub: no test here
 * reaches a feed or the Gemini API.
 *
 * See source-initialization.test.ts for why `cloudflare:test-internal` is used.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see header comment)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import {
  countedKv,
  createRunBudget,
  EXTERNAL_SUBREQUEST_BUDGET,
  EXTERNAL_SUBREQUEST_LIMIT,
  externalRemaining,
  INTERNAL_SUBREQUEST_BUDGET,
  INTERNAL_SUBREQUEST_LIMIT,
  noteExternalSubrequest,
  runWithRunBudget,
} from '../src/tasks/run-budget';
import { fetchAndIngest, MAX_NEW_ARTICLES_PER_SOURCE_PER_RUN } from '../src/tasks/fetcher';
import {
  ARTICLE_INTERNAL_RESERVE,
  ARTICLE_START_DEADLINE_SECONDS,
  ARTICLE_SUBREQUEST_RESERVE,
  BRIEF_START_DEADLINE_SECONDS,
  BRIEF_STAGE_INTERNAL_RESERVE,
  BRIEF_STAGE_SUBREQUEST_RESERVE,
  runPipeline,
} from '../src/tasks/orchestrator';
import { createDbClient } from '../src/db/client';
import * as processorModule from '../src/tasks/processor';
import * as communitySignalModule from '../src/tasks/community-signal-generator';
import { GeminiDeferredError, MAX_ATTEMPTS_PER_TASK, resetModelRouterMemory, runGeminiTask, type RouterDeps } from '../src/tasks/model-router';
import { ESCALATION_MODEL, runGeminiTaskWithEscalation } from '../src/tasks/gemini-escalation';
import { GeminiOutputValidationError } from '../src/tasks/gemini-errors';
import { SOURCE_BREAKER_FAILURE_THRESHOLD } from '../src/tasks/source-breaker';
import { createMockEnv, createMockKVNamespace } from './setup';
import type { Env, Source } from '../src/types';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

async function run(sql: string): Promise<void> {
  for (const stmt of splitSql(sql)) await DB.prepare(stmt).run();
}

function rss(...items: string[]): string {
  return `<rss version="2.0"><channel>${items.join('')}</channel></rss>`;
}

function item(guid: string, title: string, pubDate?: string): string {
  const date = pubDate === undefined ? '' : `<pubDate>${pubDate}</pubDate>`;
  return `<item><title>${title}</title><link>https://news.example.test/${guid}/</link><guid>${guid}</guid>${date}</item>`;
}

/** `n` items, newest first (as feeds list them), one hour apart. */
function items(prefix: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) =>
    item(`${prefix}-${i}`, `${prefix} story ${i}`, new Date(Date.UTC(2026, 11, 12, 12) - i * 3_600_000).toUTCString())
  );
}

/** Serves each feed URL with the given body, or the given HTTP error status; counts requests per URL. */
function serveFeeds(feeds: Record<string, string | number>): Record<string, number> {
  const calls: Record<string, number> = {};
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls[url] = (calls[url] ?? 0) + 1;
    const feed = feeds[url];
    if (typeof feed === 'number') return new Response('blocked', { status: feed, statusText: 'Forbidden' });
    if (typeof feed === 'string') return new Response(feed, { status: 200 });
    throw new Error(`Unexpected outbound fetch in test: ${url}`);
  }));
  return calls;
}

async function addSource(name: string, feedUrl: string): Promise<Source> {
  return (await DB.prepare(
    `INSERT INTO sources (name, feed_url, base_url, source_type, active)
     VALUES (?1, ?2, 'https://news.example.test', 'rss', 1) RETURNING *`
  ).bind(name, feedUrl).first<Source>())!;
}

async function latestRun(): Promise<{ row: any; summary: any }> {
  const row = await DB.prepare(
    "SELECT * FROM pipeline_jobs WHERE job_type = 'pipeline-run' ORDER BY id DESC LIMIT 1"
  ).first<any>();
  return { row, summary: row?.result ? JSON.parse(row.result) : null };
}

async function countArticles(where = '1 = 1'): Promise<number> {
  return (await DB.prepare(`SELECT COUNT(*) AS n FROM articles_raw WHERE ${where}`).first<{ n: number }>())!.n;
}

function makeDeps(): RouterDeps {
  return { nowMs: () => 1_700_000_000_000, sleep: vi.fn().mockResolvedValue(undefined), random: () => 0 };
}

beforeEach(async () => {
  resetModelRouterMemory();
  await run(schemaSql);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('run budget scope', () => {
  it('counts only inside a run; outside it nothing is limited', async () => {
    expect(externalRemaining()).toBe(Infinity);
    noteExternalSubrequest(); // ignored outside a run

    const budget = createRunBudget(10);
    await runWithRunBudget(budget, async () => {
      expect(externalRemaining()).toBe(10);
      noteExternalSubrequest();
      noteExternalSubrequest(3);
      expect(externalRemaining()).toBe(6);
      noteExternalSubrequest(20);
      expect(externalRemaining()).toBe(0); // never negative
    });
    expect(budget).toMatchObject({ external: 24, active: true });
    expect(externalRemaining()).toBe(Infinity);
  });

  it('the default budget keeps a margin below the Workers Free limit of 50', () => {
    expect(EXTERNAL_SUBREQUEST_LIMIT).toBe(50);
    expect(EXTERNAL_SUBREQUEST_BUDGET).toBe(40);
    // A run can always start at least one article and keep the brief reserve.
    expect(ARTICLE_SUBREQUEST_RESERVE + BRIEF_STAGE_SUBREQUEST_RESERVE).toBeLessThan(EXTERNAL_SUBREQUEST_BUDGET - 10);
  });

  it('countedKv counts KV operations inside a run and forwards them unchanged', async () => {
    const kv = countedKv(createMockKVNamespace());
    await kv.put('outside', '1'); // not counted
    const budget = createRunBudget();
    await runWithRunBudget(budget, async () => {
      await kv.put('k', 'v');
      expect(await kv.get('k')).toBe('v');
      await kv.delete('k');
    });
    expect(budget.kv).toBe(3);
    expect(await kv.get('outside')).toBe('1');
    expect(countedKv(undefined)).toBeUndefined();
  });
});

describe('Gemini tasks respect the run budget', () => {
  const env = () => createMockEnv({ DB, CACHE: createMockKVNamespace() }) as Env;

  it('a task starts only if the run can afford its worst case; otherwise it is deferred without a request', async () => {
    const attempt = vi.fn(async () => {
      noteExternalSubrequest();
      return 'ok';
    });
    const budget = createRunBudget(MAX_ATTEMPTS_PER_TASK + 1);
    await runWithRunBudget(budget, async () => {
      expect((await runGeminiTask(env(), 'enrichment', attempt, makeDeps())).value).toBe('ok');
      // MAX_ATTEMPTS_PER_TASK left is still enough for one more task...
      expect(externalRemaining()).toBe(MAX_ATTEMPTS_PER_TASK);
      await runGeminiTask(env(), 'event_match', attempt, makeDeps());
      // ...but fewer is not.
      const error = await runGeminiTask(env(), 'event_brief', attempt, makeDeps()).catch((e) => e);
      expect(error).toBeInstanceOf(GeminiDeferredError);
      expect(error.reason).toBe('run_budget');
      expect(error.attempts).toEqual([]);
    });
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(budget.external).toBe(2);
  });

  it('outside a run (request handling) tasks are never budget-deferred', async () => {
    const attempt = vi.fn().mockResolvedValue('ok');
    for (let i = 0; i < 60; i++) await runGeminiTask(env(), 'enrichment', attempt, makeDeps());
    expect(attempt).toHaveBeenCalledTimes(60);
  });

  it('an escalation is skipped, before reserving daily budget, when the run has no request left for it', async () => {
    const e = createMockEnv({
      DB, CACHE: createMockKVNamespace(), GEMINI_ESCALATION_ENABLED: 'true', GEMINI_ESCALATION_DAILY_LIMIT: '2',
    }) as Env;
    // Each Lite attempt returns invalid output (escalation-eligible); the second
    // one also follows a redirect, so the two attempts use all three requests.
    let call = 0;
    const attempt = vi.fn(async () => {
      noteExternalSubrequest(++call === 2 ? 2 : 1);
      throw new GeminiOutputValidationError('Invalid structure: summary must be a string');
    });
    await runWithRunBudget(createRunBudget(MAX_ATTEMPTS_PER_TASK), async () => {
      await expect(runGeminiTaskWithEscalation(e, 'event_brief', attempt, makeDeps())).rejects.toBeInstanceOf(GeminiOutputValidationError);
    });
    expect(attempt).not.toHaveBeenCalledWith(ESCALATION_MODEL);
    const reserved = await DB.prepare('SELECT COUNT(*) AS n FROM gemini_escalation_budget').first<{ n: number }>();
    expect(reserved!.n).toBe(0);
  });
});

describe('per-source cap on new articles', () => {
  const FEED = 'https://feeds.example.test/backlog.xml';

  it('stores at most the cap per run, oldest leftovers on the following runs, without duplicates', async () => {
    expect(MAX_NEW_ARTICLES_PER_SOURCE_PER_RUN).toBe(15);
    await DB.prepare('UPDATE sources SET active = 0').run();
    const source = await addSource('Backlog Feed', FEED);
    serveFeeds({ [FEED]: rss(...items('b', 20)) });
    const env = createMockEnv({ DB });

    expect(await fetchAndIngest(env, source)).toMatchObject({ parsed: 20, inserted: 15, held_back: 5 });
    // Feed order (newest first): the 15 newest are stored first.
    const stored = (await DB.prepare('SELECT external_id FROM articles_raw ORDER BY id').all<{ external_id: string }>()).results;
    expect(stored.map((r) => r.external_id)).toEqual(Array.from({ length: 15 }, (_, i) => `b-${i}`));

    expect(await fetchAndIngest(env, source)).toMatchObject({ parsed: 20, inserted: 5, held_back: 0 });
    expect(await fetchAndIngest(env, source)).toMatchObject({ parsed: 20, inserted: 0, held_back: 0 });
    expect(await countArticles()).toBe(20);
    const dupes = await DB.prepare('SELECT COUNT(*) AS n FROM (SELECT hash FROM dedup_hashes GROUP BY hash HAVING COUNT(*) > 1)').first<{ n: number }>();
    expect(dupes!.n).toBe(0);
  });

  it('counts a held-back item listed twice once', async () => {
    await DB.prepare('UPDATE sources SET active = 0').run();
    const source = await addSource('Repeat Feed', FEED);
    serveFeeds({ [FEED]: rss(...items('r', 3), item('r-2', 'r story 2')) });
    const env = createMockEnv({ DB });
    expect(await fetchAndIngest(env, source, { maxNewArticles: 1 })).toMatchObject({ parsed: 3, inserted: 1, held_back: 2 });
  });
});

describe('scheduled runs stay within the budget (local D1)', () => {
  const FEEDS = {
    next: 'https://feeds.example.test/next.xml',
    angle: 'https://feeds.example.test/angle.xml',
    decoder: 'https://feeds.example.test/decoder.xml',
  };

  async function addNewSources(): Promise<Record<keyof typeof FEEDS, Source>> {
    // The three sources of migration 0017, pointed at stub feeds.
    await DB.prepare('UPDATE sources SET active = 0').run();
    const next = await addSource('Stub The Next Web', FEEDS.next);
    const angle = await addSource('Stub SiliconANGLE', FEEDS.angle);
    const decoder = await addSource('Stub The Decoder', FEEDS.decoder);
    return { next, angle, decoder };
  }

  it('a first run over full backlogs stores at most the cap per source and stops processing at the budget', async () => {
    const { next, angle, decoder } = await addNewSources();
    serveFeeds({ [FEEDS.next]: rss(...items('n', 10)), [FEEDS.angle]: rss(...items('a', 30)), [FEEDS.decoder]: rss(...items('d', 10)) });
    // Each article needs enrichment and one event match: two requests.
    vi.spyOn(processorModule, 'processArticle').mockImplementation(async () => {
      noteExternalSubrequest(2);
    });

    await runPipeline(createMockEnv({ DB, CACHE: createMockKVNamespace() }));
    const { row, summary } = await latestRun();

    expect(row.status).toBe('completed');
    const bySource = Object.fromEntries(summary.sources.map((s: any) => [s.id, s]));
    expect(bySource[next.id]).toMatchObject({ outcome: 'healthy', parsed: 10, inserted: 10, held_back: 0 });
    expect(bySource[angle.id]).toMatchObject({ outcome: 'healthy', parsed: 30, inserted: 15, held_back: 15 });
    expect(bySource[decoder.id]).toMatchObject({ outcome: 'healthy', parsed: 10, inserted: 10, held_back: 0 });

    // 3 feed requests, then articles start while room remains for one article
    // and the brief stage: (40 - 3 - 21) / 2 + 1 = 9 articles.
    const reserve = ARTICLE_SUBREQUEST_RESERVE + BRIEF_STAGE_SUBREQUEST_RESERVE;
    const expected = Math.floor((EXTERNAL_SUBREQUEST_BUDGET - 3 - reserve) / 2) + 1;
    expect(summary.processing.attempted).toBe(expected);
    expect(summary.subrequests).toMatchObject({
      external: 3 + 2 * expected,
      budget: EXTERNAL_SUBREQUEST_BUDGET,
      limit: EXTERNAL_SUBREQUEST_LIMIT,
      processing_stopped: true,
    });
    expect(summary.subrequests.external).toBeLessThanOrEqual(EXTERNAL_SUBREQUEST_BUDGET);
    expect(summary.retries.attempted).toBe(0);
    // The rest stay pending for the next runs.
    expect(await countArticles("status = 'pending'")).toBe(35 - expected);
  });

  it('later runs pick up the held-back items and the pending backlog', async () => {
    await addNewSources();
    serveFeeds({ [FEEDS.next]: rss(...items('n', 10)), [FEEDS.angle]: rss(...items('a', 30)), [FEEDS.decoder]: rss(...items('d', 10)) });
    vi.spyOn(processorModule, 'processArticle').mockImplementation(async (_env, article) => {
      noteExternalSubrequest(2);
      await DB.prepare("UPDATE articles_raw SET status = 'processed' WHERE id = ?1").bind(article.id).run();
    });
    const env = createMockEnv({ DB, CACHE: createMockKVNamespace() });

    for (let i = 0; i < 6; i++) {
      await runPipeline(env);
      const { summary } = await latestRun();
      expect(summary.subrequests.external).toBeLessThanOrEqual(EXTERNAL_SUBREQUEST_BUDGET);
    }
    expect(await countArticles()).toBe(50);
    expect(await countArticles("status = 'pending'")).toBe(0);
    const { summary } = await latestRun();
    expect(summary.subrequests.processing_stopped).toBe(false);
  });

  it('processing also stops before internal subrequests (D1 + KV) would pass their budget', async () => {
    expect(INTERNAL_SUBREQUEST_LIMIT).toBe(1000);
    expect(INTERNAL_SUBREQUEST_BUDGET).toBe(600);
    await addNewSources();
    serveFeeds({ [FEEDS.next]: rss(...items('n', 10)), [FEEDS.angle]: rss(...items('a', 10)), [FEEDS.decoder]: rss(...items('d', 10)) });
    // An expensive article: one external request but 60 D1 statements.
    vi.spyOn(processorModule, 'processArticle').mockImplementation(async (env) => {
      noteExternalSubrequest(1);
      const db = createDbClient(env);
      for (let i = 0; i < 60; i++) await db.listSources();
    });

    await runPipeline(createMockEnv({ DB, CACHE: createMockKVNamespace() }));
    const { row, summary } = await latestRun();
    expect(row.status).toBe('completed');
    expect(summary.subrequests).toMatchObject({ processing_stopped: true, internal_budget: 600, internal_limit: 1000 });
    // External requests were not what stopped it.
    expect(summary.subrequests.external).toBeLessThan(EXTERNAL_SUBREQUEST_BUDGET - ARTICLE_SUBREQUEST_RESERVE - BRIEF_STAGE_SUBREQUEST_RESERVE);
    expect(summary.processing.attempted).toBeGreaterThan(0);
    // The last article started with room for its reserve and the brief stage's; the run stays under the budget.
    expect(summary.d1_queries + summary.subrequests.kv).toBeLessThanOrEqual(
      INTERNAL_SUBREQUEST_BUDGET - BRIEF_STAGE_INTERNAL_RESERVE - ARTICLE_INTERNAL_RESERVE + 60 + 10,
    );
    expect(summary.d1_queries + summary.subrequests.kv).toBeLessThanOrEqual(INTERNAL_SUBREQUEST_BUDGET);
  });

  it('no article starts after the wall-time deadline', async () => {
    await addNewSources();
    serveFeeds({ [FEEDS.next]: rss(...items('n', 10)), [FEEDS.angle]: rss(...items('a', 10)), [FEEDS.decoder]: rss(...items('d', 10)) });
    const base = Date.now();
    let elapsedMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => base + elapsedMs);
    // Each article takes 150 s: they start at 0, 150 and 300 s; at 450 s the 420 s deadline has passed.
    vi.spyOn(processorModule, 'processArticle').mockImplementation(async () => {
      noteExternalSubrequest(1);
      elapsedMs += 150_000;
    });

    await runPipeline(createMockEnv({ DB, CACHE: createMockKVNamespace() }));
    const { row, summary } = await latestRun();
    expect(ARTICLE_START_DEADLINE_SECONDS).toBe(420);
    expect(row.status).toBe('completed');
    expect(summary.processing.attempted).toBe(3);
    expect(summary.subrequests).toMatchObject({ processing_stopped: true, stop_reason: 'wall_time', brief_stage_stopped: false });
    expect(await countArticles("status = 'pending'")).toBe(27);
  });

  it('no brief-stage event starts after its wall-time deadline', async () => {
    await addNewSources();
    serveFeeds({ [FEEDS.next]: rss(...items('n', 2)), [FEEDS.angle]: rss(), [FEEDS.decoder]: rss() });
    const event = await DB.prepare("INSERT INTO events (event_hash, title, severity) VALUES ('ev-wall', 'Wall time', 'medium') RETURNING id").first<{ id: number }>();
    const src = await DB.prepare("SELECT id FROM sources WHERE active = 1 LIMIT 1").first<{ id: number }>();
    const old = await DB.prepare(`INSERT INTO articles_raw (external_id, source_id, title, url, published_at, status)
      VALUES ('old-1', ?1, 'Old', 'https://news.example.test/old', 1797000000, 'processed') RETURNING id`).bind(src!.id).first<{ id: number }>();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(old!.id, event!.id).run();
    const base = Date.now();
    let elapsedMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => base + elapsedMs);
    // Two articles of 350 s each: the brief stage is reached at 700 s, past the 600 s deadline.
    vi.spyOn(processorModule, 'processArticle').mockImplementation(async () => {
      noteExternalSubrequest(1);
      elapsedMs += 350_000;
    });
    const signals = vi.spyOn(communitySignalModule, 'generateCommunitySignalsForEvent').mockResolvedValue(undefined as never);

    await runPipeline(createMockEnv({ DB, CACHE: createMockKVNamespace() }));
    const { row, summary } = await latestRun();
    expect(BRIEF_START_DEADLINE_SECONDS).toBe(600);
    expect(row.status).toBe('completed');
    expect(summary.processing.attempted).toBe(2);
    expect(summary.subrequests).toMatchObject({ processing_stopped: false, stop_reason: null, brief_stage_stopped: true });
    expect(summary.briefs).toMatchObject({ state: 'ran', events: 1, generated: 0 });
    expect(signals).not.toHaveBeenCalled();
  });

  it('a blocked new source opens its breaker after the threshold; the other sources keep ingesting', async () => {
    const { next, angle, decoder } = await addNewSources();
    const calls = serveFeeds({ [FEEDS.next]: rss(...items('n', 2)), [FEEDS.angle]: 403, [FEEDS.decoder]: rss(...items('d', 2)) });
    vi.spyOn(processorModule, 'processArticle').mockResolvedValue(undefined);
    const env = createMockEnv({ DB, CACHE: createMockKVNamespace() });

    for (let i = 0; i < SOURCE_BREAKER_FAILURE_THRESHOLD; i++) await runPipeline(env);
    expect(calls[FEEDS.angle]).toBe(SOURCE_BREAKER_FAILURE_THRESHOLD);

    await runPipeline(env); // breaker open: no request for the blocked source
    expect(calls[FEEDS.angle]).toBe(SOURCE_BREAKER_FAILURE_THRESHOLD);
    const { row, summary } = await latestRun();
    expect(row.status).toBe('completed');
    expect(summary.warnings).toEqual([
      expect.objectContaining({ source_id: angle.id, reason: 'circuit_open', consecutive_failures: SOURCE_BREAKER_FAILURE_THRESHOLD }),
    ]);
    const bySource = Object.fromEntries(summary.sources.map((s: any) => [s.id, s]));
    expect(bySource[next.id]).toMatchObject({ outcome: 'healthy', parsed: 2 });
    expect(bySource[decoder.id]).toMatchObject({ outcome: 'healthy', parsed: 2 });
    expect(bySource[angle.id]).toMatchObject({ outcome: 'down', held_back: null });
    // Only the two healthy feeds were requested in this run.
    expect(summary.subrequests.external).toBe(2);
  });
});
