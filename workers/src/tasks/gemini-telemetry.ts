/**
 * Gemini attempt telemetry: one gemini_attempts row per outbound Gemini request.
 *
 * - A scope covers one cron run or one HTTP request (see src/index.ts). Rows are
 *   buffered in memory and written once, after the scope's main work has
 *   settled, as a single D1 batch that also prunes old rows.
 * - An invocation is one top-level task call (runGeminiTask or
 *   runGeminiTaskWithEscalation) and owns the correlation ID.
 * - An attempt is one call of the router's attempt callback. requestGeminiText
 *   fills it in; an attempt that never reached fetch() records nothing.
 *
 * Telemetry is best-effort and invisible to callers: nothing here throws into
 * Gemini, routing, cooldown or escalation code, nothing on that path is
 * awaited, and the router's injected clock, sleep and randomness are never
 * used. Rows hold no prompt, article, output, key or error text.
 *
 * Off by default: enabled only when GEMINI_TELEMETRY_ENABLED is exactly 'true'.
 * Unset, empty, 'false' or any other value means no capture and no writes.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Env } from '../types';
import { pacificBucketDate } from '../utils/pacific-date';
import { classifyGeminiFailure, GeminiApiError, type GeminiFailureClass } from './gemini-errors';
import type { AllowedModel, GeminiTask } from './model-router';

/** Rows older than this many Pacific calendar days are pruned at each flush. */
export const GEMINI_TELEMETRY_RETENTION_DAYS = 30;
/** Most rows one scope keeps; further rows are dropped and counted. */
export const GEMINI_TELEMETRY_BUFFER_CAP = 500;
/** Most old rows one flush deletes. */
export const GEMINI_TELEMETRY_PRUNE_LIMIT = 1_000;
/** A flush that takes longer is abandoned (the batch may still complete). */
const FLUSH_TIMEOUT_MS = 5_000;

export type GeminiAttemptOutcome = 'success' | 'retried' | 'deferred' | 'failed';
export type GeminiAttemptErrorClass = GeminiFailureClass | 'network';

export interface GeminiAttemptRow {
  correlation_id: string;
  task: GeminiTask;
  model: AllowedModel;
  attempt_number: number;
  pacific_date: string;
  started_at_ms: number;
  finished_at_ms: number;
  latency_ms: number;
  http_status: number | null;
  error_class: GeminiAttemptErrorClass | null;
  outcome: GeminiAttemptOutcome;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  thoughts_tokens: number | null;
  is_escalation: 0 | 1;
}

const INSERT_SQL = `INSERT INTO gemini_attempts (
  correlation_id, task, model, attempt_number, pacific_date, started_at_ms, finished_at_ms, latency_ms,
  http_status, error_class, outcome, prompt_tokens, completion_tokens, total_tokens, thoughts_tokens, is_escalation
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`;

const PRUNE_SQL = `DELETE FROM gemini_attempts WHERE id IN (
  SELECT id FROM gemini_attempts WHERE pacific_date < ?1 LIMIT ?2
)`;

interface Scope {
  db: D1Database;
  rows: GeminiAttemptRow[];
  dropped: number;
  flushed: boolean;
  mainWork: Promise<void> | null;
}

interface PendingAttempt {
  row: Omit<GeminiAttemptRow, 'outcome'>;
  failed: boolean;
}

interface Invocation {
  scope: Scope;
  task: GeminiTask;
  correlationId: string;
  attempts: PendingAttempt[];
}

interface AttemptSlot {
  fetched: boolean;
  startedAtMs: number;
  finishedAtMs: number;
  httpStatus: number | null;
  usage: Pick<GeminiAttemptRow, 'prompt_tokens' | 'completion_tokens' | 'total_tokens' | 'thoughts_tokens'>;
}

const scopeStore = new AsyncLocalStorage<Scope>();
const invocationStore = new AsyncLocalStorage<Invocation>();
const attemptStore = new AsyncLocalStorage<AttemptSlot>();

/** Runs `fn`, swallowing anything it throws: telemetry must never break its caller. */
function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // best-effort
  }
}

function noop(): void {}

/** Telemetry is off unless GEMINI_TELEMETRY_ENABLED is exactly 'true'. */
export function isGeminiTelemetryEnabled(env: Pick<Env, 'GEMINI_TELEMETRY_ENABLED'>): boolean {
  return env.GEMINI_TELEMETRY_ENABLED === 'true';
}

export interface GeminiTelemetryScope {
  /** Runs the scope's main work with capture active. Returns `fn`'s own promise outcome. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Writes the buffered rows once, as a single D1 batch that also prunes rows
   * older than the retention window. Waits for the main work to settle first,
   * makes no D1 call when nothing was captured, and never rejects.
   */
  flush(): Promise<void>;
}

/** A telemetry scope for one cron run or HTTP request, or null when telemetry is disabled. */
export function createGeminiTelemetryScope(env: Env): GeminiTelemetryScope | null {
  if (!isGeminiTelemetryEnabled(env) || !env.DB) return null;
  const scope: Scope = { db: env.DB, rows: [], dropped: 0, flushed: false, mainWork: null };
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const work = scopeStore.run(scope, fn);
      scope.mainWork = work.then(noop, noop);
      return work;
    },
    flush: () => flushScope(scope),
  };
}

/**
 * Writes the scope's rows once, after its main work has settled. Never rejects.
 *
 * Awaiting the main work has no timeout on purpose: a timeout would flush in
 * the middle of a run. A hung main task already hangs the invocation, with or
 * without telemetry. Only the D1 batch itself is bounded (FLUSH_TIMEOUT_MS).
 */
async function flushScope(scope: Scope): Promise<void> {
  try {
    if (scope.mainWork) await scope.mainWork;
    if (scope.flushed) return;
    scope.flushed = true;

    if (scope.dropped > 0) {
      const dropped = scope.dropped;
      safely(() => console.warn(JSON.stringify({ event: 'gemini_telemetry_rows_dropped', dropped })));
    }
    const rows = scope.rows;
    if (rows.length === 0) return;

    const statements = rows.map((r) =>
      scope.db.prepare(INSERT_SQL).bind(
        r.correlation_id, r.task, r.model, r.attempt_number, r.pacific_date, r.started_at_ms, r.finished_at_ms,
        r.latency_ms, r.http_status, r.error_class, r.outcome, r.prompt_tokens, r.completion_tokens, r.total_tokens,
        r.thoughts_tokens, r.is_escalation
      )
    );
    const cutoff = pacificBucketDate(Date.now() - GEMINI_TELEMETRY_RETENTION_DAYS * 86_400_000);
    statements.push(scope.db.prepare(PRUNE_SQL).bind(cutoff, GEMINI_TELEMETRY_PRUNE_LIMIT));

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), FLUSH_TIMEOUT_MS);
    });
    try {
      await Promise.race([scope.db.batch(statements), timeout]);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Fixed shape only: D1 error text could echo bound values.
    safely(() => console.warn(JSON.stringify({ event: 'gemini_telemetry_write_failed', rows: scope.rows.length })));
  }
}

/**
 * Runs one top-level Gemini task call as a telemetry invocation. A call made
 * inside an active invocation of the same task (runGeminiTask under
 * runGeminiTaskWithEscalation) joins it. Without an active scope this is a
 * plain call of `fn`.
 */
export function runGeminiInvocation<T>(
  task: GeminiTask,
  fn: () => Promise<T>,
  isDeferred: (error: unknown) => boolean
): Promise<T> {
  const scope = scopeStore.getStore();
  const active = invocationStore.getStore();
  if (!scope || (active && active.task === task)) return fn();

  let correlationId: string;
  try {
    correlationId = crypto.randomUUID();
  } catch {
    return fn();
  }
  const inv: Invocation = { scope, task, correlationId, attempts: [] };

  return invocationStore.run(inv, fn).then(
    (value) => {
      safely(() => finalizeInvocation(inv, false, false));
      return value;
    },
    (error: unknown) => {
      safely(() => finalizeInvocation(inv, true, isDeferred(error)));
      throw error;
    }
  );
}

function finalizeInvocation(inv: Invocation, threw: boolean, deferred: boolean): void {
  const last = inv.attempts.length - 1;
  inv.attempts.forEach((a, i) => {
    let outcome: GeminiAttemptOutcome;
    if (!a.failed) outcome = 'success';
    else if (i < last || !threw) outcome = 'retried';
    else outcome = deferred ? 'deferred' : 'failed';
    pushRow(inv.scope, { ...a.row, outcome });
  });
}

function pushRow(scope: Scope, row: GeminiAttemptRow): void {
  if (scope.flushed) return;
  if (scope.rows.length >= GEMINI_TELEMETRY_BUFFER_CAP) {
    scope.dropped++;
    return;
  }
  scope.rows.push(row);
}

/**
 * Runs one router attempt (one call of the task's attempt callback). The row is
 * kept only if the attempt reached fetch(). Without an active invocation this
 * is a plain call of `fn`.
 */
export function runGeminiAttempt<T>(model: AllowedModel, isEscalation: boolean, fn: () => Promise<T>): Promise<T> {
  const inv = invocationStore.getStore();
  if (!inv) return fn();

  const slot: AttemptSlot = {
    fetched: false,
    startedAtMs: 0,
    finishedAtMs: 0,
    httpStatus: null,
    usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null, thoughts_tokens: null },
  };
  return attemptStore.run(slot, fn).then(
    (value) => {
      safely(() => recordAttempt(inv, slot, model, isEscalation, null));
      return value;
    },
    (error: unknown) => {
      safely(() => recordAttempt(inv, slot, model, isEscalation, error));
      throw error;
    }
  );
}

function errorClassOf(error: unknown): GeminiAttemptErrorClass {
  if (error instanceof GeminiApiError && error.details.httpStatus === 0) return 'network';
  return classifyGeminiFailure(error).classification;
}

function recordAttempt(
  inv: Invocation,
  slot: AttemptSlot,
  model: AllowedModel,
  isEscalation: boolean,
  error: unknown
): void {
  if (!slot.fetched) return;
  const finished = slot.finishedAtMs || Date.now();
  inv.attempts.push({
    failed: error !== null,
    row: {
      correlation_id: inv.correlationId,
      task: inv.task,
      model,
      attempt_number: inv.attempts.length + 1,
      pacific_date: pacificBucketDate(slot.startedAtMs),
      started_at_ms: slot.startedAtMs,
      finished_at_ms: finished,
      latency_ms: Math.max(0, finished - slot.startedAtMs),
      http_status: slot.httpStatus,
      error_class: error === null ? null : errorClassOf(error),
      ...slot.usage,
      is_escalation: isEscalation ? 1 : 0,
    },
  });
}

/** A non-negative integer token count, or null when absent or malformed (never 0 for unknown). */
function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Capture hooks for requestGeminiText. Every method is a no-op outside an attempt and never throws. */
export interface GeminiRequestCapture {
  response(status: number): void;
  body(data: unknown): void;
  end(): void;
}

const NO_CAPTURE: GeminiRequestCapture = { response: noop, body: noop, end: noop };

function markOutboundRequest(): AttemptSlot | undefined {
  try {
    const slot = attemptStore.getStore();
    if (slot) {
      slot.fetched = true;
      slot.startedAtMs = Date.now();
    }
    return slot;
  } catch {
    return undefined;
  }
}

/** Call immediately before fetch(): marks the current attempt as an outbound request. */
export function startGeminiRequestCapture(): GeminiRequestCapture {
  const s = markOutboundRequest();
  if (!s) return NO_CAPTURE;
  return {
    // Only an integer status is stored: a non-integer bind would make the whole batch reject.
    response: (status) => safely(() => { s.httpStatus = Number.isInteger(status) ? status : null; }),
    body: (data) =>
      safely(() => {
        const usage = data && typeof data === 'object' ? (data as { usageMetadata?: unknown }).usageMetadata : undefined;
        if (!usage || typeof usage !== 'object') return;
        const u = usage as Record<string, unknown>;
        s.usage = {
          prompt_tokens: tokenCount(u.promptTokenCount),
          completion_tokens: tokenCount(u.candidatesTokenCount),
          total_tokens: tokenCount(u.totalTokenCount),
          thoughts_tokens: tokenCount(u.thoughtsTokenCount),
        };
      }),
    end: () => safely(() => { s.finishedAtMs = Date.now(); }),
  };
}
