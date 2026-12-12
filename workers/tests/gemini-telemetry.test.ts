/// <reference types="vite/client" />
/**
 * Gemini attempt telemetry against real local D1 and KV bindings (Miniflare).
 * Outbound fetch is fully stubbed: no Gemini request ever leaves the test.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-e2e.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import worker from '../src/index';
import {
  createGeminiTelemetryScope,
  GEMINI_TELEMETRY_BUFFER_CAP,
  GEMINI_TELEMETRY_PRUNE_LIMIT,
  GEMINI_TELEMETRY_RETENTION_DAYS,
} from '../src/tasks/gemini-telemetry';
import { generateEnrichment, requestGeminiText } from '../src/tasks/gemini';
import { GeminiDeferredError, resetModelRouterMemory, runGeminiTask, type AllowedModel, type GeminiTask, type RouterDeps } from '../src/tasks/model-router';
import { ESCALATION_MODEL, runGeminiTaskWithEscalation } from '../src/tasks/gemini-escalation';
import { GeminiApiError, GeminiOutputValidationError } from '../src/tasks/gemini-errors';
import { generateSemanticProposal } from '../src/tasks/community-signal-generator';
import { processArticle } from '../src/tasks/processor';
import { runPipeline } from '../src/tasks/orchestrator';
import { pacificBucketDate } from '../src/utils/pacific-date';
import { createMockEnv } from './setup';
import type { ArticleRaw, Env } from '../src/types';

const GEMINI_HOST = 'generativelanguage.googleapis.com';
const MODEL_A: AllowedModel = 'gemini-3.5-flash-lite';
const MODEL_B: AllowedModel = 'gemini-3.1-flash-lite';
const ROW_COLUMNS = [
  'id', 'correlation_id', 'task', 'model', 'attempt_number', 'pacific_date', 'started_at_ms', 'finished_at_ms',
  'latency_ms', 'http_status', 'error_class', 'outcome', 'prompt_tokens', 'completion_tokens', 'total_tokens',
  'thoughts_tokens', 'is_escalation',
];

interface AttemptRow {
  id: number;
  correlation_id: string;
  task: string;
  model: string;
  attempt_number: number;
  pacific_date: string;
  started_at_ms: number;
  finished_at_ms: number;
  latency_ms: number;
  http_status: number | null;
  error_class: string | null;
  outcome: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  thoughts_tokens: number | null;
  is_escalation: number;
}

// ─── Stubbed Gemini ──────────────────────────────────────────

type Reply = () => Response;
type Responder = (call: { model: string; prompt: string; n: number }) => Response;

const ok = (text: string, usage?: Record<string, unknown>): Reply => () =>
  Response.json({ candidates: [{ content: { parts: [{ text }] } }], ...(usage ? { usageMetadata: usage } : {}) });
const errorReply = (status: number, body: unknown): Reply => () =>
  new Response(JSON.stringify(body), { status, statusText: 'Stubbed', headers: { 'Content-Type': 'application/json' } });
const quota429 = (quotaId: string, retryDelay?: string): Reply =>
  errorReply(429, {
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'Quota exceeded',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId }] },
        ...(retryDelay ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] : []),
      ],
    },
  });
const rateLimited = quota429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '43s');
const dailyQuota = quota429('GenerateRequestsPerDayPerProjectPerModel-FreeTier');
const serverError = errorReply(500, { error: { code: 500, status: 'INTERNAL', message: 'Internal error' } });
const forbidden = errorReply(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Denied' } });
const badRequest = errorReply(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Bad request' } });
const networkFailure: Reply = () => { throw new TypeError('network connection lost'); };

interface GeminiCall { model: string; body: string }

/** Stubs fetch: Gemini calls take the next scripted reply (or ask `responder`); anything else fails. */
function stubGemini(replies: Reply[] | Responder): GeminiCall[] {
  const calls: GeminiCall[] = [];
  const queue = Array.isArray(replies) ? [...replies] : null;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).host !== GEMINI_HOST) throw new Error('Unexpected outbound fetch in telemetry test');
    const model = /models\/([^:]+):/.exec(url)?.[1] ?? '';
    const body = String(init?.body ?? '');
    calls.push({ model, body });
    if (queue) {
      const next = queue.shift();
      if (!next) throw new Error('No scripted Gemini reply left');
      return next();
    }
    const prompt: string = JSON.parse(body).contents?.[0]?.parts?.[0]?.text ?? '';
    return (replies as Responder)({ model, prompt, n: calls.length });
  }));
  return calls;
}

/** Deterministic router deps whose every call is observable. */
function makeDeps() {
  const nowMs = vi.fn(() => 1_765_000_000_000);
  const sleep = vi.fn(async (_ms: number) => {});
  const random = vi.fn(() => 0);
  return { nowMs, sleep, random } satisfies RouterDeps;
}

// ─── D1 helpers ──────────────────────────────────────────────

function splitSchema(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

const TELEMETRY_DDL = splitSchema(schemaSql).filter((s) => s.includes('gemini_attempts'));

interface CountingDb {
  db: D1Database;
  /** Every D1 query in order: one entry per executed statement or batch. */
  log: { kind: 'statement' | 'batch'; sql: string; size?: number }[];
}

/** Wraps a D1 binding and logs every query it executes (a batch counts as one query). */
function countingDb(real: D1Database, overrides: { batch?: (stmts: D1PreparedStatement[]) => Promise<unknown> } = {}): CountingDb {
  const log: CountingDb['log'] = [];
  const realOf = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, key) {
        if (key === 'bind') return (...args: unknown[]) => wrap(target.bind(...args), sql);
        if (key === 'first' || key === 'all' || key === 'run' || key === 'raw') {
          return (...args: unknown[]) => {
            log.push({ kind: 'statement', sql });
            return (target[key] as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    realOf.set(proxy, stmt);
    return proxy;
  };
  const db = new Proxy(real, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
      if (key === 'batch') {
        return (stmts: D1PreparedStatement[]) => {
          log.push({ kind: 'batch', sql: 'batch', size: stmts.length });
          if (overrides.batch) return overrides.batch(stmts);
          return target.batch(stmts.map((s) => realOf.get(s) ?? s));
        };
      }
      if (key === 'exec') {
        return (sql: string) => {
          log.push({ kind: 'statement', sql });
          return target.exec(sql);
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db, log };
}

describe('Gemini attempt telemetry (local D1)', () => {
  const bindings = workerEnv as unknown as { DB: D1Database; CACHE: KVNamespace };
  let env: Env;

  async function rows(): Promise<AttemptRow[]> {
    const { results } = await bindings.DB.prepare('SELECT * FROM gemini_attempts ORDER BY id').all<AttemptRow>();
    return results;
  }

  async function clearKv(): Promise<void> {
    const { keys } = await bindings.CACHE.list();
    for (const k of keys) await bindings.CACHE.delete(k.name);
  }

  /** Runs `fn` inside a telemetry scope, then flushes; returns fn's settled outcome. */
  async function inScope<T>(scopeEnv: Env, fn: () => Promise<T>): Promise<{ value?: T; error?: unknown }> {
    const scope = createGeminiTelemetryScope(scopeEnv);
    if (!scope) throw new Error('telemetry unexpectedly disabled');
    const outcome = await scope.run(fn).then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
    await expect(scope.flush()).resolves.toBeUndefined();
    return outcome;
  }

  const callGemini = (e: Env, prompt = 'PROMPT') => (model: AllowedModel) => requestGeminiText(e, model, prompt);

  /** Empties every table, children first (reverse creation order). */
  async function resetDatabase(): Promise<void> {
    const { results } = await bindings.DB
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY rowid DESC")
      .all<{ name: string }>();
    for (const { name } of results) {
      if (name.startsWith('sqlite_') || name.startsWith('_cf_')) continue;
      await bindings.DB.prepare(`DELETE FROM "${name}"`).run();
    }
  }

  beforeAll(async () => {
    for (const stmt of splitSchema(schemaSql)) {
      await bindings.DB.prepare(stmt).run();
    }
  });

  beforeEach(async () => {
    // Safety net: any fetch a test did not stub fails instead of reaching the network.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unstubbed fetch in telemetry test'); }));
    resetModelRouterMemory();
    await clearKv();
    await bindings.DB.prepare('DELETE FROM gemini_attempts').run();
    await bindings.DB.prepare('DELETE FROM gemini_escalation_budget').run();
    env = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true', DB: bindings.DB, CACHE: bindings.CACHE });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetModelRouterMemory();
  });

  // 1
  it('records a successful attempt with usageMetadata as one row', async () => {
    stubGemini([ok('{"ok":true}', { promptTokenCount: 120, candidatesTokenCount: 30, totalTokenCount: 150 })]);
    const { value } = await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));
    expect(value?.value).toBe('{"ok":true}');

    const [row, ...rest] = await rows();
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      task: 'enrichment',
      model: MODEL_A,
      attempt_number: 1,
      http_status: 200,
      error_class: null,
      outcome: 'success',
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
      thoughts_tokens: null,
      is_escalation: 0,
    });
    expect(row.correlation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.pacific_date).toBe(pacificBucketDate(row.started_at_ms));
    expect(row.finished_at_ms).toBeGreaterThanOrEqual(row.started_at_ms);
    expect(row.latency_ms).toBe(row.finished_at_ms - row.started_at_ms);
  });

  // 2
  it('stores tokens as NULL when unknown, never 0, and keeps a reported 0', async () => {
    stubGemini([
      ok('{"n":1}'), // no usageMetadata
      ok('{"n":2}', { promptTokenCount: 12 }), // partial
      ok('{"n":3}', { promptTokenCount: '7', candidatesTokenCount: -1, totalTokenCount: 1.5 }), // malformed
      ok('{"n":4}', { promptTokenCount: 5, candidatesTokenCount: 0, totalTokenCount: 14, thoughtsTokenCount: 9 }),
    ]);
    for (let i = 0; i < 4; i++) {
      await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));
    }
    const r = await rows();
    const tokens = r.map((x) => [x.prompt_tokens, x.completion_tokens, x.total_tokens, x.thoughts_tokens]);
    expect(tokens).toEqual([
      [null, null, null, null],
      [12, null, null, null],
      [null, null, null, null],
      [5, 0, 14, 9],
    ]);
    const unknown = await bindings.DB
      .prepare('SELECT COUNT(*) AS n FROM gemini_attempts WHERE prompt_tokens IS NULL AND completion_tokens IS NULL AND total_tokens IS NULL')
      .first<{ n: number }>();
    expect(unknown?.n).toBe(2);
  });

  // 3
  it('records a 429 followed by fallback-model success under one correlation ID', async () => {
    stubGemini([rateLimited, ok('{"ok":true}', { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 })]);
    const { value } = await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));
    expect(value?.model).toBe(MODEL_B);

    const r = await rows();
    expect(r.map((x) => [x.model, x.attempt_number, x.outcome, x.http_status, x.error_class])).toEqual([
      [MODEL_A, 1, 'retried', 429, 'rate_limit'],
      [MODEL_B, 2, 'success', 200, null],
    ]);
    expect(new Set(r.map((x) => x.correlation_id)).size).toBe(1);
    expect([r[0].prompt_tokens, r[0].completion_tokens, r[0].total_tokens]).toEqual([null, null, null]);
    expect(await bindings.CACHE.get(`gemini:cooldown:${MODEL_A}`)).not.toBeNull();
  });

  // 4
  it('records retry exhaustion as retried, retried, failed and rethrows the same error', async () => {
    stubGemini([serverError, serverError, serverError]);
    const deps = makeDeps();
    const { error } = await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), deps));
    expect(error).toBeInstanceOf(GeminiApiError);
    expect((error as GeminiApiError).details.httpStatus).toBe(500);
    expect(deps.sleep).toHaveBeenCalledTimes(1);

    const r = await rows();
    expect(r.map((x) => [x.model, x.attempt_number, x.outcome, x.http_status, x.error_class])).toEqual([
      [MODEL_A, 1, 'retried', 500, 'server'],
      [MODEL_A, 2, 'retried', 500, 'server'],
      [MODEL_B, 3, 'failed', 500, 'server'],
    ]);
  });

  it('records a network failure with NULL http_status and error_class network', async () => {
    stubGemini([networkFailure, ok('{"ok":true}')]);
    await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));
    const r = await rows();
    expect(r.map((x) => [x.model, x.outcome, x.http_status, x.error_class])).toEqual([
      [MODEL_A, 'retried', null, 'network'],
      [MODEL_A, 'success', 200, null],
    ]);
  });

  // 5
  it('records deferrals, and writes nothing when every model is cooling down', async () => {
    const calls = stubGemini([dailyQuota, dailyQuota]);
    const first = await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));
    expect(first.error).toBeInstanceOf(GeminiDeferredError);
    expect((first.error as GeminiDeferredError).reason).toBe('models_unavailable');
    expect((await rows()).map((x) => [x.model, x.outcome, x.http_status, x.error_class])).toEqual([
      [MODEL_A, 'retried', 429, 'daily_quota'],
      [MODEL_B, 'deferred', 429, 'daily_quota'],
    ]);

    // Both models are now cooling down: no request is sent, so no row is written.
    const second = await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));
    expect(second.error).toBeInstanceOf(GeminiDeferredError);
    expect(calls).toHaveLength(2);
    expect(await rows()).toHaveLength(2);
  });

  it('records access_denied as deferred and invalid_request as failed', async () => {
    stubGemini([forbidden, badRequest]);
    const denied = await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));
    expect(denied.error).toBeInstanceOf(GeminiDeferredError);
    const invalid = await inScope(env, () => runGeminiTask(env, 'event_match', callGemini(env), makeDeps()));
    expect(invalid.error).toBeInstanceOf(GeminiApiError);

    expect((await rows()).map((x) => [x.task, x.outcome, x.http_status, x.error_class])).toEqual([
      ['enrichment', 'deferred', 403, 'access_denied'],
      ['event_match', 'failed', 400, 'invalid_request'],
    ]);
  });

  // 6
  it('records invalid output on HTTP 200 with its token counts', async () => {
    const usage = { promptTokenCount: 40, candidatesTokenCount: 8, totalTokenCount: 48 };
    stubGemini([ok('not json', usage), ok('still not json', usage)]);
    const { error } = await inScope(env, () => runGeminiTask(env, 'enrichment', (m) => generateEnrichment(env, 'PROMPT', m), makeDeps()));
    expect(error).toBeInstanceOf(GeminiOutputValidationError);
    expect((await rows()).map((x) => [x.outcome, x.http_status, x.error_class, x.total_tokens])).toEqual([
      ['retried', 200, 'invalid_output', 48],
      ['failed', 200, 'invalid_output', 48],
    ]);
  });

  // 7
  it('records the escalation attempt in the same invocation with is_escalation = 1', async () => {
    const escEnv = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true',
      DB: bindings.DB,
      CACHE: bindings.CACHE,
      GEMINI_ESCALATION_ENABLED: 'true',
      GEMINI_ESCALATION_DAILY_LIMIT: '1',
    });
    stubGemini([ok('{"valid":false}'), ok('{"valid":false}'), ok('{"valid":true}', { promptTokenCount: 9, totalTokenCount: 9 })]);
    const attempt = async (m: AllowedModel) => {
      const raw = JSON.parse(await requestGeminiText(escEnv, m, 'PROMPT')) as { valid: boolean };
      if (!raw.valid) throw new GeminiOutputValidationError('invalid brief');
      return raw;
    };
    const { value } = await inScope(escEnv, () => runGeminiTaskWithEscalation(escEnv, 'event_brief', attempt, makeDeps()));
    expect(value?.escalated).toBe(true);
    expect(value?.model).toBe(ESCALATION_MODEL);

    const r = await rows();
    expect(r.map((x) => [x.model, x.attempt_number, x.outcome, x.error_class, x.is_escalation])).toEqual([
      [MODEL_A, 1, 'retried', 'invalid_output', 0],
      [MODEL_B, 2, 'retried', 'invalid_output', 0],
      [ESCALATION_MODEL, 3, 'success', null, 1],
    ]);
    expect(new Set(r.map((x) => x.correlation_id)).size).toBe(1);
    const budget = await bindings.DB.prepare('SELECT reserved_count FROM gemini_escalation_budget').first<{ reserved_count: number }>();
    expect(budget?.reserved_count).toBe(1);
  });

  it('records a failed escalation attempt as failed with is_escalation = 1 and rethrows its error', async () => {
    const escEnv = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true',
      DB: bindings.DB,
      CACHE: bindings.CACHE,
      GEMINI_ESCALATION_ENABLED: 'true',
      GEMINI_ESCALATION_DAILY_LIMIT: '1',
    });
    stubGemini([ok('{"valid":false}'), ok('{"valid":false}'), ok('{"valid":false}', { totalTokenCount: 9 })]);
    const thrown: unknown[] = [];
    const attempt = async (m: AllowedModel) => {
      const raw = JSON.parse(await requestGeminiText(escEnv, m, 'PROMPT')) as { valid: boolean };
      if (!raw.valid) {
        const err = new GeminiOutputValidationError(`invalid brief from ${m}`);
        thrown.push(err);
        throw err;
      }
      return raw;
    };
    const { error } = await inScope(escEnv, () => runGeminiTaskWithEscalation(escEnv, 'event_brief', attempt, makeDeps()));
    expect(thrown).toHaveLength(3);
    expect(error).toBe(thrown[2]); // the escalation attempt's own error reaches the caller unchanged

    const r = await rows();
    expect(r.map((x) => [x.model, x.attempt_number, x.outcome, x.error_class, x.is_escalation, x.total_tokens])).toEqual([
      [MODEL_A, 1, 'retried', 'invalid_output', 0, null],
      [MODEL_B, 2, 'retried', 'invalid_output', 0, null],
      [ESCALATION_MODEL, 3, 'failed', 'invalid_output', 1, 9],
    ]);
    expect(new Set(r.map((x) => x.correlation_id)).size).toBe(1);
  });

  // 8
  describe('a failed telemetry write never affects the Gemini call', () => {
    it('table missing: the call succeeds, the flush resolves and logs a fixed-shape warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await bindings.DB.prepare('DROP TABLE gemini_attempts').run();
      try {
        stubGemini([ok('{"ok":true}')]);
        const { value, error } = await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));
        expect(error).toBeUndefined();
        expect(value?.value).toBe('{"ok":true}');
        expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'gemini_telemetry_write_failed', rows: 1 }));
      } finally {
        for (const stmt of TELEMETRY_DDL) await bindings.DB.prepare(stmt).run();
      }
    });

    it('a response without a status stores NULL and does not make the batch reject or drop other rows', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const body = { candidates: [{ content: { parts: [{ text: '{"ok":2}' }] } }] };
      const statusless = (() => ({ ok: true, json: async () => body }) as unknown as Response) as Reply;
      stubGemini([ok('{"ok":1}', { totalTokenCount: 4 }), statusless]);
      const { error } = await inScope(env, async () => {
        await runGeminiTask(env, 'enrichment', callGemini(env), makeDeps());
        await runGeminiTask(env, 'event_match', callGemini(env), makeDeps());
      });
      expect(error).toBeUndefined();
      expect((await rows()).map((x) => [x.task, x.outcome, x.http_status, x.total_tokens])).toEqual([
        ['enrichment', 'success', 200, 4],
        ['event_match', 'success', null, null],
      ]);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('gemini_telemetry_write_failed');
    });

    it('batch rejects: the call succeeds and no D1 error text is logged', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const failing = countingDb(bindings.DB, { batch: () => Promise.reject(new Error('D1 exploded with SENTINEL-DETAIL')) });
      const failEnv = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true', DB: failing.db, CACHE: bindings.CACHE });
      stubGemini([ok('{"ok":true}')]);
      const { value, error } = await inScope(failEnv, () => runGeminiTask(failEnv, 'enrichment', callGemini(failEnv), makeDeps()));
      expect(error).toBeUndefined();
      expect(value?.value).toBe('{"ok":true}');
      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('gemini_telemetry_write_failed');
      expect(logged).not.toContain('SENTINEL-DETAIL');
    });

    it('batch hangs: the call is unaffected and the flush gives up without rejecting', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const hanging = countingDb(bindings.DB, { batch: () => new Promise(() => {}) });
      const hangEnv = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true', DB: hanging.db, CACHE: bindings.CACHE });
      stubGemini([ok('{"ok":true}')]);
      const scope = createGeminiTelemetryScope(hangEnv)!;
      const result = await scope.run(() => runGeminiTask(hangEnv, 'enrichment', callGemini(hangEnv), makeDeps()));
      expect(result.value).toBe('{"ok":true}');
      await expect(scope.flush()).resolves.toBeUndefined();
      expect(hanging.log.filter((q) => q.kind === 'batch')).toHaveLength(1);
    }, 15_000);
  });

  // 9
  it('covers event_match (through processArticle) and community_signal', async () => {
    await resetDatabase();
    const src = await bindings.DB
      .prepare("INSERT INTO sources (name, feed_url, base_url, source_type, active) VALUES ('Tel Wire', 'https://feeds.tel.test/rss', 'https://tel.test', 'rss', 0) RETURNING id")
      .first<{ id: number }>();
    // The existing event needs an article in the 72-hour window and shared words
    // with the new one, or the candidate pre-filter skips the match request.
    const existing = await bindings.DB
      .prepare("INSERT INTO events (event_hash, title, description, severity, status) VALUES ('tel-existing', 'Acme telemetry outage', 'Already tracked', 'high', 'active') RETURNING id")
      .first<{ id: number }>();
    const earlier = await bindings.DB
      .prepare(
        `INSERT INTO articles_raw (external_id, source_id, title, url, published_at, fetched_at, status)
         VALUES ('tel-ext-0', ?1, 'Acme telemetry outage hits users', 'https://tel.test/a0', 1764996400, 1764996400, 'processed') RETURNING id`
      )
      .bind(src!.id)
      .first<{ id: number }>();
    await bindings.DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(earlier!.id, existing!.id).run();
    const article = await bindings.DB
      .prepare(
        `INSERT INTO articles_raw (external_id, source_id, title, url, summary, raw_content, published_at, fetched_at, language, status)
         VALUES ('tel-ext-1', ?1, 'Telemetry article', 'https://tel.test/a1', 'Summary', 'Body', 1765000000, 1765000000, 'en', 'processing') RETURNING *`
      )
      .bind(src!.id)
      .first<ArticleRaw>();

    stubGemini(({ prompt }) => {
      if (prompt.includes('semantic event matching engine')) return ok('{"match": false, "event_id": null}', { totalTokenCount: 30 })();
      if (prompt.includes('Analyze this article')) {
        return ok(JSON.stringify({ summary: 'S', topics: ['AI'], events: [{ title: 'Acme telemetry outage widens', description: 'D', severity: 'low' }] }), { totalTokenCount: 50 })();
      }
      return ok('community proposal', { totalTokenCount: 20 })();
    });

    const { error } = await inScope(env, () => processArticle(env, article!));
    expect(error).toBeUndefined();
    await inScope(env, () => generateSemanticProposal('COMMUNITY PROMPT', env));
    // A mockAI call sends no request and writes no row.
    await inScope(env, () => generateSemanticProposal('COMMUNITY PROMPT', env, async () => 'mocked'));

    const r = await rows();
    expect(r.map((x) => [x.task, x.outcome, x.total_tokens])).toEqual([
      ['enrichment', 'success', 50],
      ['event_match', 'success', 30],
      ['community_signal', 'success', 20],
    ]);
    expect(new Set(r.map((x) => x.correlation_id)).size).toBe(3);
  });

  // 10
  it('stores no prompt, output, API key or error body text', async () => {
    const secretEnv = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true', DB: bindings.DB, CACHE: bindings.CACHE, GEMINI_API_KEY: 'KEY-SENTINEL-1234567890' });
    stubGemini([
      errorReply(500, { error: { code: 500, status: 'INTERNAL', message: 'ERRBODY-SENTINEL' } }),
      ok('OUTPUT-SENTINEL', { totalTokenCount: 3 }),
    ]);
    await inScope(secretEnv, () => runGeminiTask(secretEnv, 'enrichment', callGemini(secretEnv, 'PROMPT-SENTINEL'), makeDeps()));

    const r = await rows();
    expect(r).toHaveLength(2);
    expect(Object.keys(r[0]).sort()).toEqual([...ROW_COLUMNS].sort());
    const stored = JSON.stringify(r);
    for (const sentinel of ['KEY-SENTINEL', 'PROMPT-SENTINEL', 'OUTPUT-SENTINEL', 'ERRBODY-SENTINEL', 'key=']) {
      expect(stored).not.toContain(sentinel);
    }
  });

  // 11
  it('keeps concurrent task calls apart', async () => {
    let p1Failures = 0;
    stubGemini(({ prompt }) => {
      if (prompt === 'P1' && p1Failures++ === 0) return serverError();
      return ok(`reply ${prompt}`)();
    });
    await inScope(env, () =>
      Promise.all([
        runGeminiTask(env, 'enrichment', callGemini(env, 'P1'), makeDeps()),
        runGeminiTask(env, 'enrichment', callGemini(env, 'P2'), makeDeps()),
        runGeminiTask(env, 'event_match', callGemini(env, 'P3'), makeDeps()),
      ])
    );
    const r = await rows();
    expect(r).toHaveLength(4);
    const byCorrelation = new Map<string, AttemptRow[]>();
    for (const row of r) byCorrelation.set(row.correlation_id, [...(byCorrelation.get(row.correlation_id) ?? []), row]);
    expect(byCorrelation.size).toBe(3);
    const shapes = [...byCorrelation.values()].map((g) => g.map((x) => `${x.task}#${x.attempt_number}:${x.outcome}`).join(',')).sort();
    expect(shapes).toEqual(['enrichment#1:retried,enrichment#2:success', 'enrichment#1:success', 'event_match#1:success']);
  });

  // 12
  describe('scopes and entry points', () => {
    it('cron: rows are flushed once, after the pipeline has finished', async () => {
      await resetDatabase();
      await bindings.DB
        .prepare("INSERT INTO sources (name, feed_url, base_url, source_type, active) VALUES ('Cron Wire', 'https://feeds.cron.test/rss', 'https://cron.test', 'rss', 1)")
        .run();
      const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>Cron</title>
        <item><title>Cron story</title><link>https://cron.test/s1</link><guid>cron-guid-1</guid>
        <description>Cron story body.</description><pubDate>Mon, 05 Oct 2026 10:00:00 GMT</pubDate></item>
        </channel></rss>`;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://feeds.cron.test/rss') return new Response(feed, { status: 200 });
        if (new URL(url).host === GEMINI_HOST) {
          return ok(JSON.stringify({ summary: 'S', topics: [], events: [] }), { totalTokenCount: 11 })();
        }
        throw new Error(`Unexpected fetch ${url}`);
      }));

      const counted = countingDb(bindings.DB);
      const cronEnv = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true', DB: counted.db, CACHE: bindings.CACHE });
      const waits: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;

      await worker.scheduled({} as ScheduledEvent, cronEnv, ctx);
      expect(waits).toHaveLength(2);
      await Promise.all(waits);

      const batches = counted.log.filter((q) => q.kind === 'batch');
      expect(batches).toEqual([{ kind: 'batch', sql: 'batch', size: 2 }]); // 1 row + prune
      // The pipeline's last query records its final status; the flush comes after it.
      let finalStatus = -1;
      counted.log.forEach((q, i) => { if (q.sql.startsWith('UPDATE pipeline_jobs SET status')) finalStatus = i; });
      expect(finalStatus).toBeGreaterThanOrEqual(0);
      expect(counted.log.indexOf(batches[0])).toBe(counted.log.length - 1);
      expect(counted.log.indexOf(batches[0])).toBeGreaterThan(finalStatus);
      expect((await rows()).map((x) => [x.task, x.outcome, x.total_tokens])).toEqual([['enrichment', 'success', 11]]);
    });

    it('HTTP: a request without Gemini calls makes no telemetry D1 query', async () => {
      const counted = countingDb(bindings.DB);
      const httpEnv = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true', DB: counted.db, CACHE: bindings.CACHE });
      const waits: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
      const res = await worker.fetch(new Request('http://localhost/api/v1/health'), httpEnv, ctx);
      // No completed pipeline run in this database, so health answers 503 degraded.
      expect(res.status).toBe(503);
      await Promise.all(waits);
      expect(counted.log.filter((q) => q.kind === 'batch' || q.sql.includes('gemini_attempts'))).toHaveLength(0);
    });

    it("is off by default: only GEMINI_TELEMETRY_ENABLED='true' captures and writes", async () => {
      const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>Switch</title>
        <item><title>Switch story</title><link>https://switch.test/s1</link><guid>switch-guid-1</guid>
        <description>Switch story body.</description><pubDate>Mon, 05 Oct 2026 10:00:00 GMT</pubDate></item>
        </channel></rss>`;
      let gemini = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://feeds.switch.test/rss') return new Response(feed, { status: 200 });
        if (new URL(url).host === GEMINI_HOST) {
          gemini++;
          return ok(JSON.stringify({ summary: 'S', topics: [], events: [] }), { totalTokenCount: 11 })();
        }
        throw new Error(`Unexpected fetch ${url}`);
      }));

      /** One cron run from an identical starting state; returns what it did. */
      const cron = async (value: string | undefined) => {
        resetModelRouterMemory();
        await clearKv();
        await resetDatabase();
        await bindings.DB
          .prepare("INSERT INTO sources (name, feed_url, base_url, source_type, active) VALUES ('Switch Wire', 'https://feeds.switch.test/rss', 'https://switch.test', 'rss', 1)")
          .run();
        gemini = 0;
        const counted = countingDb(bindings.DB);
        const e = createMockEnv({ DB: counted.db, CACHE: bindings.CACHE, GEMINI_TELEMETRY_ENABLED: value });
        const ctx = { waitUntil: vi.fn(), passThroughOnException: () => {} } as unknown as ExecutionContext;
        await worker.scheduled({} as ScheduledEvent, e, ctx);
        const waits = (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as Promise<unknown>);
        await Promise.all(waits);
        const articles = await bindings.DB.prepare('SELECT title, status FROM articles_raw ORDER BY id').all();
        return {
          scope: createGeminiTelemetryScope(e) !== null,
          waits: waits.length,
          gemini,
          rows: (await rows()).length,
          batches: counted.log.filter((q) => q.kind === 'batch').length,
          telemetryQueries: counted.log.filter((q) => q.kind === 'batch' || q.sql.includes('gemini_attempts')).length,
          pipelineQueries: counted.log.filter((q) => q.kind !== 'batch').map((q) => q.sql).sort(),
          articles: articles.results,
        };
      };

      const off = { scope: false, waits: 1, gemini: 1, rows: 0, batches: 0, telemetryQueries: 0 };
      const unset = await cron(undefined);
      expect(unset).toMatchObject(off);
      for (const value of ['', 'false', 'FALSE', 'True', '1', 'yes']) {
        const result = await cron(value);
        expect(result, `GEMINI_TELEMETRY_ENABLED=${JSON.stringify(value)}`).toMatchObject(off);
        expect(result).toEqual(unset); // off is off: same queries, same data
      }

      const on = await cron('true');
      expect(on).toMatchObject({ scope: true, waits: 2, gemini: 1, rows: 1, batches: 1, telemetryQueries: 1 });
      // Turning it on adds only the one flush batch: the pipeline's own queries and data are unchanged.
      expect(on.pipelineQueries).toEqual(unset.pipelineQueries);
      expect(on.articles).toEqual(unset.articles);
    });

    it(`caps the buffer at ${GEMINI_TELEMETRY_BUFFER_CAP} rows and counts the rest`, async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      stubGemini(() => ok('{"ok":true}')());
      await inScope(env, async () => {
        for (let i = 0; i < GEMINI_TELEMETRY_BUFFER_CAP + 3; i++) {
          await runGeminiTask(env, 'enrichment', callGemini(env), makeDeps());
        }
      });
      expect(await rows()).toHaveLength(GEMINI_TELEMETRY_BUFFER_CAP);
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'gemini_telemetry_rows_dropped', dropped: 3 }));
    }, 60_000);
  });

  // 13
  it(`prunes rows older than ${GEMINI_TELEMETRY_RETENTION_DAYS} Pacific days, bounded per flush, using the index`, async () => {
    // Freeze the clock so the flush computes the same cutoff as this test, even across Pacific midnight.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const cutoff = pacificBucketDate(now - GEMINI_TELEMETRY_RETENTION_DAYS * 86_400_000);
    const dayBefore = pacificBucketDate(Date.parse(`${cutoff}T12:00:00Z`) - 86_400_000);
    const insert = (date: string) =>
      bindings.DB
        .prepare(
          `INSERT INTO gemini_attempts (correlation_id, task, model, attempt_number, pacific_date, started_at_ms, finished_at_ms, latency_ms, outcome)
           VALUES ('old', 'enrichment', ?2, 1, ?1, 0, 0, 0, 'success')`
        )
        .bind(date, MODEL_A);
    const old = [...Array.from({ length: GEMINI_TELEMETRY_PRUNE_LIMIT + 4 }, () => insert('2000-01-01')), insert(dayBefore)];
    for (let i = 0; i < old.length; i += 100) await bindings.DB.batch(old.slice(i, i + 100));
    await insert(cutoff).run();

    stubGemini([ok('{"ok":true}')]);
    await inScope(env, () => runGeminiTask(env, 'enrichment', callGemini(env), makeDeps()));

    const count = async (where: string, ...params: unknown[]) =>
      (await bindings.DB.prepare(`SELECT COUNT(*) AS n FROM gemini_attempts WHERE ${where}`).bind(...params).first<{ n: number }>())?.n;
    expect(await count('pacific_date < ?1', cutoff)).toBe(5); // 1,005 old rows, 1,000 deleted
    expect(await count('pacific_date = ?1', cutoff)).toBe(1); // the boundary day is kept
    expect(await count("correlation_id <> 'old'")).toBe(1); // the new row

    const plan = async (sql: string) =>
      JSON.stringify((await bindings.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind('2026-01-01', '2026-01-31').all()).results);
    const report = await plan(
      `SELECT pacific_date, task, model, COUNT(*), SUM(prompt_tokens), SUM(completion_tokens), SUM(total_tokens), SUM(thoughts_tokens)
       FROM gemini_attempts WHERE pacific_date BETWEEN ?1 AND ?2 GROUP BY pacific_date, task, model`
    );
    expect(report).toContain('COVERING INDEX idx_gemini_attempts_day');
    const prune = await plan('SELECT id FROM gemini_attempts WHERE pacific_date < ?1 LIMIT ?2');
    expect(prune).toContain('idx_gemini_attempts_day');
  });

  it('flushes with exactly one D1 batch: every row plus the prune statement', async () => {
    const counted = countingDb(bindings.DB);
    const flushEnv = createMockEnv({ GEMINI_TELEMETRY_ENABLED: 'true', DB: counted.db, CACHE: bindings.CACHE });
    stubGemini([rateLimited, ok('{"ok":true}'), ok('{"ok":true}')]);
    const scope = createGeminiTelemetryScope(flushEnv)!;
    await scope.run(async () => {
      await runGeminiTask(flushEnv, 'enrichment', callGemini(flushEnv), makeDeps());
      await runGeminiTask(flushEnv, 'event_match', callGemini(flushEnv), makeDeps());
    });
    expect(counted.log).toHaveLength(0); // nothing is written before the flush
    await scope.flush();
    await scope.flush(); // a second flush is a no-op
    expect(counted.log).toEqual([{ kind: 'batch', sql: 'batch', size: 4 }]); // 3 rows + prune
    expect(await rows()).toHaveLength(3);
  });

  it('telemetry on vs off gives identical results, errors, requests, router calls and KV state', async () => {
    type Scenario = { replies: Reply[]; task: GeminiTask };
    const scenarios: Scenario[] = [
      { task: 'enrichment', replies: [rateLimited, serverError, ok('{"ok":true}', { totalTokenCount: 5 })] },
      { task: 'event_match', replies: [dailyQuota, dailyQuota] },
      { task: 'claim_comparison', replies: [ok('not json'), ok('not json either')] },
    ];

    const run = async (value: string | undefined) => {
      const out: unknown[] = [];
      for (const s of scenarios) {
        resetModelRouterMemory();
        await clearKv();
        const e = createMockEnv({ DB: bindings.DB, CACHE: bindings.CACHE, GEMINI_TELEMETRY_ENABLED: value });
        const calls = stubGemini(s.replies);
        const deps = makeDeps();
        const call = () => runGeminiTask(e, s.task, (m) => generateEnrichment(e, 'PROMPT', m).then((v) => JSON.stringify(v)), deps);
        const scope = createGeminiTelemetryScope(e);
        const settled = await (scope ? scope.run(call) : call()).then(
          (value) => ({ value }),
          (error: unknown) => ({
            error: { name: (error as Error).name, message: (error as Error).message, ...(error instanceof GeminiDeferredError ? { attempts: error.attempts, retryAt: error.retryAt } : {}) },
          })
        );
        if (scope) await scope.flush();
        const kv: Record<string, string | null> = {};
        for (const m of [MODEL_A, MODEL_B]) kv[m] = await bindings.CACHE.get(`gemini:cooldown:${m}`);
        out.push({
          settled,
          calls,
          kv,
          nowMs: deps.nowMs.mock.calls.length,
          sleep: deps.sleep.mock.calls,
          random: deps.random.mock.calls.length,
        });
        vi.unstubAllGlobals();
      }
      return out;
    };

    const unset = await run(undefined); // the default: off
    expect(await rows()).toHaveLength(0);
    const disabled = await run('false');
    expect(await rows()).toHaveLength(0);
    const on = await run('true');
    expect(await rows()).toHaveLength(7);
    expect(disabled).toEqual(unset);
    expect(on).toEqual(unset);
  });

  // Measures the D1 queries of a steady-state hourly run and what telemetry adds.
  it('a typical hourly pipeline run: telemetry adds exactly one D1 query', async () => {
    const SOURCES = 10;
    const seedSources = async () => {
      await resetDatabase();
      for (let s = 0; s < SOURCES; s++) {
        await bindings.DB
          .prepare('INSERT INTO sources (name, feed_url, base_url, source_type, active) VALUES (?1, ?2, ?3, ?4, 1)')
          .bind(`Load Wire ${s}`, `https://feeds.load.test/${s}.xml`, `https://load${s}.test`, 'rss')
          .run();
      }
    };

    let itemsPerFeed = 20;
    let eventSeq = 0;
    const feed = (s: number) =>
      `<?xml version="1.0"?><rss version="2.0"><channel><title>Load ${s}</title>${Array.from({ length: itemsPerFeed }, (_, i) =>
        `<item><title>Load ${s} story ${i}</title><link>https://load${s}.test/${i}</link><guid>load-${s}-${i}</guid>` +
        `<description>Story ${i} from source ${s}.</description><pubDate>${new Date(Date.UTC(2026, 9, 5, 0, i)).toUTCString()}</pubDate></item>`
      ).join('')}</channel></rss>`;
    const usage = { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 };
    let geminiCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const feedMatch = /^https:\/\/feeds\.load\.test\/(\d+)\.xml$/.exec(url);
      if (feedMatch) return new Response(feed(Number(feedMatch[1])), { status: 200 });
      if (new URL(url).host !== GEMINI_HOST) throw new Error(`Unexpected fetch ${url}`);
      geminiCalls++;
      const prompt: string = JSON.parse(String(init?.body)).contents[0].parts[0].text;
      if (prompt.includes('Analyze this article')) {
        eventSeq++;
        return ok(JSON.stringify({
          summary: 'Summary', topics: ['Models', 'Policy'],
          events: [{ title: `Load event ${eventSeq}`, description: `Event ${eventSeq}`, severity: 'medium' }],
        }), usage)();
      }
      if (prompt.includes('semantic event matching engine')) return ok('{"match": false, "event_id": null}', usage)();
      if (prompt.includes('intelligence briefing analyst')) {
        const id = Number(/<article_context id="(\d+)"/.exec(prompt)?.[1]);
        return ok(JSON.stringify({
          summary: 'A grounded summary of the reported developments.',
          why_it_matters: 'It matters for the industry.',
          key_developments: ['A development'], key_entities: [], uncertainties: [],
          source_references: [{ article_id: id, claim_context: 'Reported here' }],
        }), usage)();
      }
      return badRequest(); // narrative delta / claim comparison: fail fast
    }));

    const measure = async (telemetry: boolean) => {
      resetModelRouterMemory();
      await clearKv();
      await seedSources();
      itemsPerFeed = 20;
      eventSeq = 0;
      await runPipeline(createMockEnv({ DB: bindings.DB, CACHE: bindings.CACHE })); // seeding run
      itemsPerFeed = 22; // two new items per source this hour

      const counted = countingDb(bindings.DB);
      const runEnv = createMockEnv({ DB: counted.db, CACHE: bindings.CACHE, GEMINI_TELEMETRY_ENABLED: telemetry ? 'true' : undefined });
      geminiCalls = 0;
      const scope = createGeminiTelemetryScope(runEnv);
      if (scope) {
        await scope.run(() => runPipeline(runEnv));
        await scope.flush();
      } else {
        await runPipeline(runEnv);
      }
      return { queries: counted.log.length, batches: counted.log.filter((q) => q.kind === 'batch').length, geminiCalls };
    };

    const off = await measure(false);
    const on = await measure(true);
    expect(on.geminiCalls).toBe(off.geminiCalls);
    expect(on.geminiCalls).toBeGreaterThan(0);
    expect(on.queries).toBe(off.queries + 1);
    expect(on.batches).toBe(off.batches + 1);
    expect(await rows()).toHaveLength(on.geminiCalls);
  }, 120_000);
});
