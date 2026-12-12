/**
 * Severity cap for single-source events.
 *
 * An event reported by only one source is not corroborated, so the API never
 * shows it above 'medium': a stored 'critical', 'high' or 'warning' severity
 * is served as 'medium' while the event's articles come from fewer than two
 * distinct sources. The stored value is not changed: once a second source
 * joins the event, its stored severity is served again.
 *
 * Severity order, highest first: critical, high, warning, medium, info, low.
 * Unknown values are served unchanged.
 *
 * Ranking: in the events list (priority sort) corroborated events (two or more
 * sources) come before single-source events within each freshness tier, and
 * the capped severity is what the sort and the `severity` filter use. In the
 * personalized and since-last-seen feeds the capped severity is what earns the
 * severity points, so a single-source event earns none (see utils/ranking.ts).
 */

export const SINGLE_SOURCE_MAX_SEVERITY = 'medium';
/** A severity needs this many distinct sources to be served above 'medium'. */
export const CORROBORATING_SOURCES = 2;
const ABOVE_CAP = ['critical', 'high', 'warning'] as const;

/** The severity the API serves for an event with `sourceCount` distinct sources. */
export function capSeverity<S extends string | null>(severity: S, sourceCount: number | null | undefined): S | typeof SINGLE_SOURCE_MAX_SEVERITY {
  if (severity === null) return severity;
  if ((sourceCount ?? 0) >= CORROBORATING_SOURCES) return severity;
  return (ABOVE_CAP as readonly string[]).includes(severity.toLowerCase()) ? SINGLE_SOURCE_MAX_SEVERITY : severity;
}

/** The same rule as an SQL expression over a severity column and a distinct-source count. */
export function cappedSeveritySql(severityExpr: string, sourceCountExpr: string): string {
  return `CASE WHEN COALESCE(${sourceCountExpr}, 0) < ${CORROBORATING_SOURCES} AND LOWER(${severityExpr}) IN (${ABOVE_CAP.map((s) => `'${s}'`).join(', ')}) THEN '${SINGLE_SOURCE_MAX_SEVERITY}' ELSE ${severityExpr} END`;
}
