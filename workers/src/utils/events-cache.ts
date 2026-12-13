/**
 * Precomputed public events views.
 *
 * GET /api/v1/events serves only from KV. At the end of each hourly pipeline run
 * `precomputeEventsCache` reads the stats of every active event once (one D1
 * statement), derives the list + summary of each supported shape in memory and
 * writes each to KV. The values are the same for every visitor.
 *
 * `selectEvents` mirrors the filter, order and LIMIT of DbClient.getActiveEvents
 * (the SQL stays the fallback for the default shape on a KV miss).
 */

import type { ActiveEventStatRow } from '../db/client';
import { createDbClient } from '../db/client';
import type { Env } from '../types';
import { eventCategory } from './categories';
import { generateCacheKey, setCache } from './cache';
import { getEventFreshness, type Freshness } from './freshness';

export const EVENTS_SORTS = ['priority', 'recent', 'coverage'] as const;
export type EventsSort = (typeof EVENTS_SORTS)[number];
export const EVENTS_FRESHNESS = ['developing', 'active', 'stale'] as const;
export const EVENTS_SEVERITIES = ['critical', 'high', 'warning', 'medium', 'info', 'low'] as const;

export interface EventsShape {
  freshness?: Freshness;
  severity?: string;
  /** Omitted or 'priority' is the default sort. */
  sort?: EventsSort;
}

export interface EventsPayload {
  items: (ActiveEventStatRow & { category: ReturnType<typeof eventCategory>; freshness: Freshness })[];
  summary: { total: number; developing: number; active: number; stale: number };
}

/** The list is capped at 50 items (same as the SQL LIMIT). */
export const EVENTS_LIST_LIMIT = 50;
/** Precomputed values live 90 min: one hourly run plus slack for a late or skipped run. */
export const EVENTS_PRECOMPUTE_TTL_SECONDS = 5400;
/** D1-fallback write-through for the default shape after a KV miss: at most 48 KV writes a day. */
export const EVENTS_FALLBACK_TTL_SECONDS = 1800;
/** A run may use at most this many internal subrequests (D1 statements + KV operations) after the precompute. */
export const EVENTS_PRECOMPUTE_INTERNAL_CAP = 555;

/**
 * The shapes the events page can request and that are precomputed (18):
 * the default, each single filter or non-default sort, and each freshness with
 * each non-default sort. KV writes: 18 a run, 432 a day; with the fallback's at
 * most 48 a day that stays under 500.
 */
export const PRECOMPUTED_SHAPES: readonly EventsShape[] = (() => {
  const shapes: EventsShape[] = [{}];
  for (const freshness of EVENTS_FRESHNESS) shapes.push({ freshness });
  for (const severity of EVENTS_SEVERITIES) shapes.push({ severity });
  for (const sort of ['recent', 'coverage'] as const) shapes.push({ sort });
  for (const freshness of EVENTS_FRESHNESS) {
    for (const sort of ['recent', 'coverage'] as const) shapes.push({ freshness, sort });
  }
  return shapes;
})();

/** KV key of a shape; the default shape keeps the key 'active_events:'. */
export function eventsShapeKey(shape: EventsShape): string {
  return generateCacheKey('active_events', {
    freshness: shape.freshness,
    severity: shape.severity,
    sort: shape.sort && shape.sort !== 'priority' ? shape.sort : undefined,
  });
}

const PRECOMPUTED_KEYS = new Set(PRECOMPUTED_SHAPES.map(eventsShapeKey));

export function isPrecomputedShape(shape: EventsShape): boolean {
  return PRECOMPUTED_KEYS.has(eventsShapeKey(shape));
}

export function isDefaultShape(shape: EventsShape): boolean {
  return eventsShapeKey(shape) === eventsShapeKey({});
}

const SEVERITY_RANK: Record<string, number> = { critical: 1, high: 2, warning: 3, medium: 4, info: 5, low: 6 };

function isDeveloping(r: ActiveEventStatRow, now: number): boolean {
  return r.last_published_at !== null && r.last_published_at > now - 86400 && r.article_count > 1;
}
function isStale(r: ActiveEventStatRow, now: number): boolean {
  return r.last_published_at !== null && r.last_published_at <= now - 172800;
}
function isActive(r: ActiveEventStatRow, now: number): boolean {
  return r.last_published_at === null || (r.last_published_at > now - 172800 && !isDeveloping(r, now));
}

/** SQLite ordering: NULL sorts lowest, so DESC puts it last. */
function desc(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function compare(sort: EventsSort, now: number): (a: ActiveEventStatRow, b: ActiveEventStatRow) => number {
  if (sort === 'recent') {
    return (a, b) => desc(a.last_published_at, b.last_published_at) || b.article_count - a.article_count || b.id - a.id;
  }
  if (sort === 'coverage') {
    return (a, b) => a.article_count !== b.article_count
      ? b.article_count - a.article_count
      : desc(a.last_published_at, b.last_published_at) || b.id - a.id;
  }
  const bucket = (r: ActiveEventStatRow) => (isDeveloping(r, now) ? 1 : isStale(r, now) ? 3 : 2);
  return (a, b) =>
    bucket(a) - bucket(b) ||
    (a.source_count >= 2 ? 0 : 1) - (b.source_count >= 2 ? 0 : 1) ||
    (SEVERITY_RANK[a.severity] ?? 7) - (SEVERITY_RANK[b.severity] ?? 7) ||
    b.article_count - a.article_count ||
    desc(a.last_published_at, b.last_published_at) ||
    b.id - a.id;
}

/** The list (top 50 of the shape) and the summary (all active events) for one shape. */
export function selectEvents(rows: ActiveEventStatRow[], nowSeconds: number, shape: EventsShape): EventsPayload {
  const summary = { total: rows.length, developing: 0, active: 0, stale: 0 };
  for (const r of rows) {
    if (isDeveloping(r, nowSeconds)) summary.developing++;
    if (isStale(r, nowSeconds)) summary.stale++;
    if (isActive(r, nowSeconds)) summary.active++;
  }

  const matches = rows.filter((r) => {
    if (shape.severity && r.severity !== shape.severity) return false;
    if (shape.freshness === 'developing') return isDeveloping(r, nowSeconds);
    if (shape.freshness === 'stale') return isStale(r, nowSeconds);
    if (shape.freshness === 'active') return isActive(r, nowSeconds);
    return true;
  });
  matches.sort(compare(shape.sort ?? 'priority', nowSeconds));

  return {
    items: matches.slice(0, EVENTS_LIST_LIMIT).map((e) => ({
      ...e,
      category: eventCategory(e.title),
      freshness: getEventFreshness(e.last_published_at, e.article_count, nowSeconds),
    })),
    summary,
  };
}

export interface EventsPrecomputeResult {
  shapes: number;
  written: number;
  failed: number;
  /** Set when nothing was attempted. */
  skipped: 'budget' | null;
}

/**
 * Reads every active event once (1 D1 statement) and writes each shape to KV
 * (PRECOMPUTED_SHAPES.length puts). `internalUsed` is the run's D1 statements
 * plus KV operations so far; the precompute is skipped if it would pass
 * EVENTS_PRECOMPUTE_INTERNAL_CAP. A D1 error throws; a failed KV put counts as
 * failed and the others still run. The caller wraps this in try/catch.
 */
export async function precomputeEventsCache(
  env: Env,
  nowSeconds: number,
  internalUsed: number
): Promise<EventsPrecomputeResult> {
  const shapes = PRECOMPUTED_SHAPES.length;
  if (internalUsed + 1 + shapes > EVENTS_PRECOMPUTE_INTERNAL_CAP) {
    return { shapes, written: 0, failed: 0, skipped: 'budget' };
  }
  const rows = await createDbClient(env).getActiveEventStats();
  const results = await Promise.allSettled(
    PRECOMPUTED_SHAPES.map((shape) =>
      setCache(eventsShapeKey(shape), selectEvents(rows, nowSeconds, shape), env, EVENTS_PRECOMPUTE_TTL_SECONDS)
    )
  );
  const written = results.filter((r) => r.status === 'fulfilled').length;
  return { shapes, written, failed: shapes - written, skipped: null };
}
