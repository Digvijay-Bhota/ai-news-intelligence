/**
 * Public health status (GET /api/v1/health), for people and for an external
 * uptime monitor.
 *
 * It reports only counts and timestamps: the deployed version, when the
 * pipeline last completed a run, and how many active sources are healthy or
 * have their circuit breaker open. No ids, URLs, error text or secrets.
 *
 * Status:
 * - 'healthy' (HTTP 200): a pipeline run completed in the last
 *   PIPELINE_STALE_SECONDS, and at least one active source's breaker is closed.
 * - 'degraded' (HTTP 503), with `degraded_reasons`:
 *   - 'pipeline_stale': no completed run in the last PIPELINE_STALE_SECONDS
 *     (or none at all). Runs are hourly, so this means about three missed runs.
 *   - 'all_sources_breaker_open': every active source's breaker is open.
 *   - 'no_active_sources': no active source has a feed URL.
 *   - 'database_unavailable': the status could not be read from D1 (for
 *     example after the free plan's daily read limit was reached).
 *
 * A run that completed with source warnings counts as completed. A source
 * counts as healthy only when its last fetch succeeded (status 'healthy'); one
 * not fetched yet has no health row and counts as neither healthy nor open. A source's
 * breaker counts as open from the moment it trips until a probe succeeds,
 * including while a probe is due (see tasks/source-breaker.ts).
 */
import { sourceBreakerDecision } from '../tasks/source-breaker';

export const PIPELINE_STALE_SECONDS = 3 * 3600;

export type HealthDegradedReason = 'pipeline_stale' | 'all_sources_breaker_open' | 'no_active_sources' | 'database_unavailable';

export interface HealthSnapshot {
  /** completed_at of the latest completed pipeline run, Unix seconds. */
  last_success_at: number | null;
  /** Every source with active = 1, with its health row if any. */
  sources: {
    feed_url: string | null;
    status: string | null;
    consecutive_failures: number | null;
    last_failure_at: number | null;
  }[];
}

export interface HealthReport {
  status: 'healthy' | 'degraded';
  degraded_reasons: HealthDegradedReason[];
  pipeline: { last_success_at: number | null; last_success_age_seconds: number | null; stale_after_seconds: number };
  sources: { active: number; healthy: number; breaker_open: number } | null;
}

/** The health status for a snapshot read at `now` (Unix seconds); a null snapshot means D1 could not be read. */
export function evaluateHealth(snapshot: HealthSnapshot | null, now: number): HealthReport {
  if (!snapshot) {
    return {
      status: 'degraded',
      degraded_reasons: ['database_unavailable'],
      pipeline: { last_success_at: null, last_success_age_seconds: null, stale_after_seconds: PIPELINE_STALE_SECONDS },
      sources: null,
    };
  }

  const reasons: HealthDegradedReason[] = [];
  const last = typeof snapshot.last_success_at === 'number' ? snapshot.last_success_at : null;
  const age = last === null ? null : Math.max(0, now - last);
  if (age === null || age > PIPELINE_STALE_SECONDS) reasons.push('pipeline_stale');

  const active = snapshot.sources.filter((s) => typeof s.feed_url === 'string' && s.feed_url.trim() !== '');
  const healthy = active.filter((s) => s.status === 'healthy').length;
  const breakerOpen = active.filter(
    (s) =>
      sourceBreakerDecision(
        s.status === null ? null : { status: s.status, consecutive_failures: s.consecutive_failures ?? 0, last_failure_at: s.last_failure_at },
        now
      ).state !== 'closed'
  ).length;
  if (active.length === 0) reasons.push('no_active_sources');
  else if (breakerOpen === active.length) reasons.push('all_sources_breaker_open');

  return {
    status: reasons.length === 0 ? 'healthy' : 'degraded',
    degraded_reasons: reasons,
    pipeline: { last_success_at: last, last_success_age_seconds: age, stale_after_seconds: PIPELINE_STALE_SECONDS },
    sources: { active: active.length, healthy, breaker_open: breakerOpen },
  };
}

/** Workers version metadata binding (`[version_metadata]` in wrangler.toml). */
export interface VersionMetadata {
  id?: string;
  tag?: string;
  timestamp?: string;
}

/** The deployed Worker version and when it was created (Unix seconds), or nulls when the binding is absent. */
export function deploymentInfo(meta: VersionMetadata | undefined): { version_id: string | null; deployed_at: number | null } {
  const id = typeof meta?.id === 'string' && /^[0-9a-f-]{8,64}$/i.test(meta.id) ? meta.id : null;
  const ms = typeof meta?.timestamp === 'string' ? Date.parse(meta.timestamp) : NaN;
  return { version_id: id, deployed_at: Number.isFinite(ms) ? Math.floor(ms / 1000) : null };
}
