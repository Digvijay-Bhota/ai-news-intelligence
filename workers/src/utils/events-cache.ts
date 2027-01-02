/**
 * Precomputed public events views.
 *
 * GET /api/v1/events serves only from KV. At the end of each hourly pipeline run
 * `precomputeEventsCache` reads the stats of every active event once (one D1
 * statement), derives the list + summary of each supported shape in memory, adds the
 * lead image of every listed event (one more statement for all of them) and
 * writes two KV values: the default shape, and one bundle holding all the other
 * shapes (EventsBundle). The values are the same for every visitor.
 *
 * `selectEvents` mirrors the filter, order and LIMIT of DbClient.getActiveEvents
 * (the SQL stays the fallback for the default shape on a KV miss).
 */

import type { ActiveEventStatRow, EventImageCandidateRow } from '../db/client';
import { createDbClient } from '../db/client';
import type { Env } from '../types';
import { sanitizeArticleImageFields } from './article-image';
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

/**
 * The lead image of an event: its best article that stored an image from an approved host
 * (see pickLeadImages). All three are null when there is none. Optional on a list item because
 * values cached before these fields existed do not have them.
 */
export interface EventLeadImage {
  image_url: string | null;
  image_credit: string | null;
  /** The original article's URL (http or https), so the image can link to its source. */
  image_link: string | null;
}

export interface EventsPayload {
  items: (ActiveEventStatRow & { category: ReturnType<typeof eventCategory>; freshness: Freshness } & Partial<EventLeadImage>)[];
  summary: { total: number; developing: number; active: number; stale: number };
  /** Unix seconds when this value was computed. Older values are still served (see EVENTS_CACHE_TTL_SECONDS). */
  generated_at: number;
}

/** The list is capped at 50 items (same as the SQL LIMIT). */
export const EVENTS_LIST_LIMIT = 50;
/**
 * KV lifetime of every events value, precomputed or written by the default
 * shape's D1 fallback: 24 h. A stale value is served, never dropped (the
 * response carries generated_at); the hourly run refreshes it.
 */
export const EVENTS_CACHE_TTL_SECONDS = 86400;
/** A run may use at most this many internal subrequests (D1 statements + KV operations) after the precompute. */
export const EVENTS_PRECOMPUTE_INTERNAL_CAP = 555;
/** D1 statements of the precompute: the stats of every active event, and one batched lead-image query. */
export const EVENTS_PRECOMPUTE_D1_STATEMENTS = 2;

/**
 * The shapes the events page can request and that are precomputed (18):
 * the default, each single filter or non-default sort, and each freshness with
 * each non-default sort. KV writes: EVENTS_PRECOMPUTE_KV_PUTS a run, 48 a day
 * (the default shape's D1 fallback writes only when its key is missing). Any
 * other valid shape is derived in memory from the default value
 * (filterEventsPayload).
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

/** KV key of the bundle of the non-default shapes. No shape key can equal it. */
export const EVENTS_BUNDLE_KEY = 'active_events:all';
/** KV puts of the precompute: the default shape and the bundle. */
export const EVENTS_PRECOMPUTE_KV_PUTS = 2;

/**
 * Every non-default precomputed shape in one KV value. An event listed by several
 * shapes is stored once in `items`; `shapes` maps a shape key to the ids of its
 * list, in order. The summary counts all active events, so one serves every shape.
 */
export interface EventsBundle {
  generated_at: number;
  summary: EventsPayload['summary'];
  items: EventsPayload['items'];
  shapes: Record<string, number[]>;
}

/** `payloads` are the shapes of one run (same summary, generated_at and item per event). */
export function buildEventsBundle(shapes: readonly EventsShape[], payloads: readonly EventsPayload[]): EventsBundle {
  const items = new Map<number, EventsPayload['items'][number]>();
  const ids: Record<string, number[]> = {};
  shapes.forEach((shape, i) => {
    if (isDefaultShape(shape)) return;
    for (const item of payloads[i].items) items.set(item.id, item);
    ids[eventsShapeKey(shape)] = payloads[i].items.map((item) => item.id);
  });
  return {
    generated_at: payloads[0].generated_at,
    summary: payloads[0].summary,
    items: [...items.values()],
    shapes: ids,
  };
}

/** The payload of one shape, or null if the bundle does not hold it. */
export function eventsFromBundle(bundle: EventsBundle, shape: EventsShape): EventsPayload | null {
  const ids = bundle.shapes?.[eventsShapeKey(shape)];
  if (!ids) return null;
  const byId = new Map(bundle.items.map((item) => [item.id, item]));
  const items = ids.flatMap((id) => byId.get(id) ?? []);
  return { items, summary: bundle.summary, generated_at: bundle.generated_at };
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
    generated_at: nowSeconds,
  };
}

/**
 * Any valid shape that is not precomputed (or not in KV yet): the default
 * shape's items filtered and ordered in memory, with the default summary. No D1.
 * Limited to the default value's items (its top 50 by priority).
 */
export function filterEventsPayload(base: EventsPayload, shape: EventsShape, minArticles: number): EventsPayload {
  let items = base.items.filter(
    (i) =>
      (!shape.severity || i.severity === shape.severity) &&
      (!shape.freshness || i.freshness === shape.freshness) &&
      i.article_count >= minArticles
  );
  const sort = shape.sort ?? 'priority';
  if (sort !== 'priority') items = [...items].sort(compare(sort, 0));
  return { items, summary: base.summary, generated_at: base.generated_at };
}

const NO_LEAD_IMAGE: EventLeadImage = { image_url: null, image_credit: null, image_link: null };
const MAX_IMAGE_LINK_LENGTH = 1000;

/** The article URL if it is a plain http(s) URL of a sane length, else null. */
function httpUrlOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IMAGE_LINK_LENGTH) return null;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'https:' || protocol === 'http:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * The lead image per event from its candidate rows (best first, as EVENT_IMAGE_CANDIDATES_SQL
 * returns them). Each URL is re-validated against the exact hosts approved for the article's
 * source (utils/image-hosts.ts), so a revoked host or a malformed URL is skipped and the next
 * candidate is tried. Events without a valid image are absent from the map.
 */
export function pickLeadImages(rows: readonly EventImageCandidateRow[]): Map<number, EventLeadImage> {
  const out = new Map<number, EventLeadImage>();
  for (const row of rows) {
    if (out.has(row.event_id)) continue;
    const checked = sanitizeArticleImageFields({ source: row.source, image_url: row.image_url, image_credit: row.image_credit });
    if (!checked.image_url) continue;
    out.set(row.event_id, {
      image_url: checked.image_url,
      image_credit: checked.image_credit,
      image_link: httpUrlOrNull(row.link),
    });
  }
  return out;
}

/**
 * Lead images of the given events with one D1 statement (none for an empty list). Best effort:
 * a D1 error is logged and gives no images, so the events list itself is still served or cached.
 */
export async function loadLeadImages(env: Env, eventIds: readonly number[]): Promise<Map<number, EventLeadImage>> {
  try {
    return pickLeadImages(await createDbClient(env).getEventImageCandidates(eventIds));
  } catch (err) {
    try {
      console.warn(JSON.stringify({ event: 'events_lead_images_failed', error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    } catch {
      // logging must never affect the list
    }
    return new Map();
  }
}

/** Adds the three image fields to every item: the lead image of its event, or nulls. */
export function attachLeadImages<T extends { id: number }>(items: readonly T[], images: ReadonlyMap<number, EventLeadImage>): (T & EventLeadImage)[] {
  return items.map((item) => ({ ...item, ...(images.get(item.id) ?? NO_LEAD_IMAGE) }));
}

export interface EventsPrecomputeResult {
  /** Shapes covered by the run. */
  shapes: number;
  /** KV puts that succeeded and failed, out of EVENTS_PRECOMPUTE_KV_PUTS. */
  written: number;
  failed: number;
  /** Set when nothing was attempted. */
  skipped: 'budget' | null;
}

/**
 * Reads every active event once (1 D1 statement), reads the lead images of all listed events in
 * one more statement (EVENTS_PRECOMPUTE_D1_STATEMENTS in total) and writes the default shape
 * and the bundle of the others to KV (EVENTS_PRECOMPUTE_KV_PUTS puts). `internalUsed` is
 * the run's D1 statements plus KV operations so far; the precompute is skipped if it would pass
 * EVENTS_PRECOMPUTE_INTERNAL_CAP. A D1 error of the stats statement throws (an error of the
 * image statement only leaves the images null); a failed KV put counts as
 * failed and the others still run. The caller wraps this in try/catch.
 *
 * `onListed`, if given, is called once with the hashes of every event that is in
 * at least one precomputed list (no extra D1 or KV operation), before the puts.
 * The reactions precompute (utils/reactions.ts) uses it.
 */
export async function precomputeEventsCache(
  env: Env,
  nowSeconds: number,
  internalUsed: number,
  onListed?: (eventHashes: string[]) => void
): Promise<EventsPrecomputeResult> {
  const shapes = PRECOMPUTED_SHAPES.length;
  if (internalUsed + EVENTS_PRECOMPUTE_D1_STATEMENTS + EVENTS_PRECOMPUTE_KV_PUTS > EVENTS_PRECOMPUTE_INTERNAL_CAP) {
    return { shapes, written: 0, failed: 0, skipped: 'budget' };
  }
  const rows = await createDbClient(env).getActiveEventStats();
  const selected = PRECOMPUTED_SHAPES.map((shape) => selectEvents(rows, nowSeconds, shape));
  // One statement for every event in any list, not one per event or per shape.
  const images = await loadLeadImages(env, [...new Set(selected.flatMap((payload) => payload.items.map((item) => item.id)))]);
  const payloads = selected.map((payload) => ({ ...payload, items: attachLeadImages(payload.items, images) }));
  onListed?.([...new Set(payloads.flatMap((payload) => payload.items.map((item) => item.hash)))]);
  // PRECOMPUTED_SHAPES[0] is the default shape.
  const results = await Promise.allSettled([
    setCache(eventsShapeKey(PRECOMPUTED_SHAPES[0]), payloads[0], env, EVENTS_CACHE_TTL_SECONDS),
    setCache(EVENTS_BUNDLE_KEY, buildEventsBundle(PRECOMPUTED_SHAPES, payloads), env, EVENTS_CACHE_TTL_SECONDS),
  ]);
  const written = results.filter((r) => r.status === 'fulfilled').length;
  return { shapes, written, failed: EVENTS_PRECOMPUTE_KV_PUTS - written, skipped: null };
}
