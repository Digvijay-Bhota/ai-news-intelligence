/**
 * Per-source circuit breaker for feed ingestion.
 *
 * Uses only the existing source_health columns: `status`, `consecutive_failures`
 * and `last_failure_at`. No extra state is stored. A source whose last fetch
 * failed, with at least SOURCE_BREAKER_FAILURE_THRESHOLD consecutive failures, is
 * skipped until its backoff has passed since that failure; then the next run
 * makes ONE probe fetch. A failed probe adds a failure (doubling the backoff,
 * up to the cap). A successful probe resets the failure count, which closes the
 * breaker at once.
 *
 * The cron runs hourly, so backoffs shorter than an hour still fetch every run.
 * With the constants below the cadence while failing is: every run for the
 * first 5 failures (backoffs up to 1 h), then every 2 h, 4 h, and from the
 * 8th consecutive failure every 6 h. The cap means a failing source is never
 * skipped for more than 6 h (plus the gap to the next run).
 */

import type { SourceHealth } from '../types';

/** Consecutive failed fetches before the breaker opens. */
export const SOURCE_BREAKER_FAILURE_THRESHOLD = 3;
/** Backoff after the failure that opens the breaker; doubles with each later failure. */
export const SOURCE_BREAKER_BASE_BACKOFF_SECONDS = 15 * 60;
/** Longest backoff: a failing source is probed at least this often. */
export const SOURCE_BREAKER_MAX_BACKOFF_SECONDS = 6 * 60 * 60;
/**
 * Slack for run timing: the cron starts a few seconds after the hour while the
 * failure was recorded later in the previous run, so a backoff of exactly N
 * hours would otherwise skip one run too many.
 */
export const SOURCE_BREAKER_GRACE_SECONDS = 5 * 60;

export type SourceBreakerDecision =
  /** Fetch normally. */
  | { state: 'closed' }
  /** The backoff has passed: make one probe fetch. */
  | { state: 'probe' }
  /** Skip this run; the next probe is due at `next_probe_at` (Unix seconds). */
  | { state: 'open'; next_probe_at: number };

/** Backoff in seconds after `consecutiveFailures` failures (meaningful from the threshold up). */
export function sourceBreakerBackoffSeconds(consecutiveFailures: number): number {
  const doublings = Math.min(Math.max(0, consecutiveFailures - SOURCE_BREAKER_FAILURE_THRESHOLD), 30);
  return Math.min(SOURCE_BREAKER_BASE_BACKOFF_SECONDS * 2 ** doublings, SOURCE_BREAKER_MAX_BACKOFF_SECONDS);
}

/**
 * Whether to fetch a source in this run. Anything unexpected (no health row,
 * a missing or future failure time) means fetch: the breaker only ever skips
 * for a bounded, known time.
 */
export function sourceBreakerDecision(
  health: Pick<SourceHealth, 'status' | 'consecutive_failures' | 'last_failure_at'> | null,
  now: number,
): SourceBreakerDecision {
  if (!health || health.status !== 'down') return { state: 'closed' };
  const failures = Number(health.consecutive_failures);
  if (!Number.isFinite(failures) || failures < SOURCE_BREAKER_FAILURE_THRESHOLD) return { state: 'closed' };

  const lastFailure = health.last_failure_at;
  if (typeof lastFailure !== 'number' || !Number.isFinite(lastFailure)) return { state: 'probe' };
  // A failure time in the future (clock skew or a bad row) must not hold the breaker open.
  if (lastFailure > now + SOURCE_BREAKER_GRACE_SECONDS) return { state: 'probe' };

  const nextProbeAt = lastFailure + sourceBreakerBackoffSeconds(failures);
  if (now >= nextProbeAt - SOURCE_BREAKER_GRACE_SECONDS) return { state: 'probe' };
  return { state: 'open', next_probe_at: nextProbeAt };
}
