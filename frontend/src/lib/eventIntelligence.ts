/**
 * Event Intelligence — ranking, source corroboration, claim-comparison summary,
 * client TTL caching, and rate-limit-aware detail enrichment.
 *
 * Uses only existing public GET endpoints (/api/events and /api/events/:hash).
 * Never triggers brief or claim-comparison generation.
 */

import type {
  ClaimComparison,
  EventDetailResponse,
  EventSummary,
  GlobalFreshnessSummary,
} from '../types';

export const MAX_DETAIL_REQUESTS = 8;
/** Aligns with backend KV cache TTL (300 seconds in workers/src/router.ts). */
export const CACHE_TTL_MS = 300_000;
/** Minimum remaining requests reserved so this page avoids exhausting IP limits. */
export const RATE_LIMIT_RESERVE = 2;
const DETAIL_BATCH_SIZE = 4;
const CACHE_STORAGE_PREFIX = 'ai_news_event_intel_v1:';

export type EventDetailData = EventDetailResponse['data'];

export type EventCoverageTier = 'multi-source' | 'single-source' | 'unknown';

export type ClaimAgreementState =
  | 'agree'
  | 'differ'
  | 'mixed'
  | 'evolving'
  | 'unconfirmed'
  | 'none';

export interface ClaimAgreementSummary {
  state: ClaimAgreementState;
  totalClaims: number;
  consensusCount: number;
  disputedCount: number;
  evolvingCount: number;
  unconfirmedCount: number;
  sampleClaim: string | null;
  sampleClaimStatus: string | null;
}

export interface EventIntelligenceItem {
  hash: string;
  title: string;
  description: string | null;
  freshness: 'developing' | 'active' | 'stale';
  severity: string;
  sourceCount: number | null;
  articleCount: number;
  coverageTier: EventCoverageTier;
  lastUpdatedAt: number | null;
  detailLoaded: boolean;
  briefSnippet: string | null;
  briefIsStale: boolean;
  agreement: ClaimAgreementSummary;
  topSources: string[];
}

export interface RateLimitInfo {
  limit: number | null;
  remaining: number | null;
  resetAt: number | null;
}

export interface EventIntelligenceResult {
  items: EventIntelligenceItem[];
  summary: GlobalFreshnessSummary | null;
  detailBudgetUsed: number;
  failedDetails: number;
  rateLimited: boolean;
  fromCache: boolean;
  rateLimit: RateLimitInfo;
}

export class EventIntelligenceRateLimitError extends Error {
  readonly retryAfterSeconds: number | null;

  constructor(message: string, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'EventIntelligenceRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

interface CacheEntry<T> {
  cachedAt: number;
  value: T;
}

const memoryCache = new Map<string, CacheEntry<unknown>>();

function readCache<T>(key: string, nowMs: number): T | null {
  const fullKey = `${CACHE_STORAGE_PREFIX}${key}`;
  const mem = memoryCache.get(fullKey) as CacheEntry<T> | undefined;
  if (mem && nowMs - mem.cachedAt < CACHE_TTL_MS) {
    return mem.value;
  }
  if (mem) {
    memoryCache.delete(fullKey);
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(fullKey);
      if (raw) {
        const parsed = JSON.parse(raw) as CacheEntry<T>;
        if (parsed && typeof parsed.cachedAt === 'number' && nowMs - parsed.cachedAt < CACHE_TTL_MS) {
          memoryCache.set(fullKey, parsed);
          return parsed.value;
        }
        sessionStorage.removeItem(fullKey);
      }
    }
  } catch {
    // Storage may be unavailable or restricted; ignore gracefully.
  }
  return null;
}

function writeCache<T>(key: string, value: T, nowMs: number): void {
  const fullKey = `${CACHE_STORAGE_PREFIX}${key}`;
  const entry: CacheEntry<T> = { cachedAt: nowMs, value };
  memoryCache.set(fullKey, entry);
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(fullKey, JSON.stringify(entry));
    }
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function clearEventIntelligenceCache(): void {
  memoryCache.clear();
  try {
    if (typeof sessionStorage !== 'undefined') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith(CACHE_STORAGE_PREFIX)) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        sessionStorage.removeItem(k);
      }
    }
  } catch {
    // Ignore storage errors.
  }
}

function parseHeaderInt(headers: Headers | undefined, name: string): number | null {
  if (!headers) return null;
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function extractRateLimitInfo(headers?: Headers): RateLimitInfo {
  return {
    limit: parseHeaderInt(headers, 'X-RateLimit-Limit'),
    remaining: parseHeaderInt(headers, 'X-RateLimit-Remaining'),
    resetAt: parseHeaderInt(headers, 'X-RateLimit-Reset'),
  };
}

function computeRetrySeconds(headers: Headers | undefined, nowSeconds: number): number | null {
  const retryAfter = parseHeaderInt(headers, 'Retry-After');
  if (retryAfter !== null && retryAfter > 0) return retryAfter;
  const resetAt = parseHeaderInt(headers, 'X-RateLimit-Reset');
  if (resetAt !== null && resetAt > nowSeconds) return resetAt - nowSeconds;
  return null;
}

function nonEmptyText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateSnippet(text: string, maxLength = 190): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) return collapsed;
  const slice = collapsed.slice(0, maxLength - 1);
  const lastSpace = slice.lastIndexOf(' ');
  return `${lastSpace > maxLength * 0.6 ? slice.slice(0, lastSpace) : slice}…`;
}

/**
 * Ranks active events with most recent and best-covered stories first.
 * Active and developing events always precede stale events.
 */
export function rankActiveEvents(
  items: EventSummary[],
  nowSeconds = Math.floor(Date.now() / 1000)
): EventSummary[] {
  const scoreFor = (item: EventSummary): number => {
    const freshnessBoost = item.freshness === 'developing' ? 16 : 0;
    const sources = Math.min(Math.max(0, item.source_count ?? 0), 12);
    const articles = Math.min(Math.max(0, item.article_count ?? 0), 24);
    const ts = item.last_published_at ?? item.first_published_at ?? 0;
    const ageHours = ts > 0 ? Math.min(Math.max(0, (nowSeconds - ts) / 3600), 168) : 168;
    return freshnessBoost + sources * 24 + articles * 3 - ageHours;
  };

  return [...items].sort((a, b) => {
    const aStale = a.freshness === 'stale' ? 1 : 0;
    const bStale = b.freshness === 'stale' ? 1 : 0;
    if (aStale !== bStale) return aStale - bStale;

    const scoreDiff = scoreFor(b) - scoreFor(a);
    if (Math.abs(scoreDiff) > 0.001) return scoreDiff;

    const bTs = b.last_published_at ?? b.first_published_at ?? 0;
    const aTs = a.last_published_at ?? a.first_published_at ?? 0;
    if (bTs !== aTs) return bTs - aTs;

    const bSources = b.source_count ?? 0;
    const aSources = a.source_count ?? 0;
    if (bSources !== aSources) return bSources - aSources;

    if ((b.article_count ?? 0) !== (a.article_count ?? 0)) {
      return (b.article_count ?? 0) - (a.article_count ?? 0);
    }
    return a.hash.localeCompare(b.hash);
  });
}

/** Summarizes cross-source claim agreement vs disagreement from stored comparisons. */
export function summarizeClaimComparisons(
  comparisons?: ClaimComparison[] | null
): ClaimAgreementSummary {
  if (!Array.isArray(comparisons) || comparisons.length === 0) {
    return {
      state: 'none',
      totalClaims: 0,
      consensusCount: 0,
      disputedCount: 0,
      evolvingCount: 0,
      unconfirmedCount: 0,
      sampleClaim: null,
      sampleClaimStatus: null,
    };
  }

  let consensusCount = 0;
  let disputedCount = 0;
  let evolvingCount = 0;
  let unconfirmedCount = 0;

  for (const c of comparisons) {
    const status = typeof c?.status === 'string' ? c.status.toLowerCase() : '';
    if (status === 'consensus') consensusCount++;
    else if (status === 'disputed') disputedCount++;
    else if (status === 'evolving') evolvingCount++;
    else if (status === 'unconfirmed') unconfirmedCount++;
  }

  let state: ClaimAgreementState = 'none';
  if (disputedCount > 0 && consensusCount > 0) state = 'mixed';
  else if (disputedCount > 0) state = 'differ';
  else if (consensusCount > 0) state = 'agree';
  else if (evolvingCount > 0) state = 'evolving';
  else if (unconfirmedCount > 0) state = 'unconfirmed';

  const preferred =
    comparisons.find(c => c.status === 'disputed' && nonEmptyText(c.claim)) ??
    comparisons.find(c => c.status === 'evolving' && nonEmptyText(c.claim)) ??
    comparisons.find(c => c.status === 'consensus' && nonEmptyText(c.claim)) ??
    comparisons.find(c => nonEmptyText(c.claim));

  return {
    state,
    totalClaims: comparisons.length,
    consensusCount,
    disputedCount,
    evolvingCount,
    unconfirmedCount,
    sampleClaim: preferred ? truncateSnippet(preferred.claim, 140) : null,
    sampleClaimStatus: preferred?.status ?? null,
  };
}

export function classifyCoverageTier(sourceCount: number | null): EventCoverageTier {
  if (sourceCount === null) return 'unknown';
  return sourceCount >= 2 ? 'multi-source' : 'single-source';
}

/** Maps list item + optional event detail into the UI view model using only real fields. */
export function buildIntelligenceItem(
  event: EventSummary,
  detail?: EventDetailData | null
): EventIntelligenceItem {
  const sourceCount =
    typeof event.source_count === 'number'
      ? event.source_count
      : typeof detail?.coverage?.total_sources === 'number'
        ? detail.coverage.total_sources
        : null;

  const articleCount =
    typeof event.article_count === 'number'
      ? event.article_count
      : detail?.coverage?.total_articles ?? 0;

  const lastUpdatedAt =
    event.last_published_at ??
    detail?.event?.last_published_at ??
    event.first_published_at ??
    detail?.coverage?.first_published_at ??
    null;

  const rawSummary =
    detail?.brief_metadata?.status === 'completed' ? nonEmptyText(detail.brief?.summary) : null;

  const topSources = Array.isArray(detail?.coverage?.sources)
    ? detail.coverage.sources
        .map(s => nonEmptyText(s?.name))
        .filter((name): name is string => name !== null)
    : [];

  return {
    hash: event.hash,
    title: event.title,
    description: nonEmptyText(event.description),
    freshness: event.freshness,
    severity: event.severity,
    sourceCount,
    articleCount,
    coverageTier: classifyCoverageTier(sourceCount),
    lastUpdatedAt,
    detailLoaded: Boolean(detail),
    briefSnippet: rawSummary ? truncateSnippet(rawSummary, 190) : null,
    briefIsStale: detail?.brief_metadata?.is_stale === true,
    agreement: summarizeClaimComparisons(detail?.claim_comparisons),
    topSources,
  };
}

interface HttpJsonResult<T> {
  status: number;
  ok: boolean;
  data: T | null;
  rateLimit: RateLimitInfo;
  retryAfterSeconds: number | null;
}

async function fetchJsonWithMeta<T>(
  url: string,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  nowSeconds: number
): Promise<HttpJsonResult<T>> {
  const res = await fetchFn(url, { signal });
  const rateLimit = extractRateLimitInfo(res.headers);
  const retryAfterSeconds = computeRetrySeconds(res.headers, nowSeconds);
  let data: T | null = null;
  if (res.ok) {
    data = (await res.json()) as T;
  }
  return {
    status: res.status,
    ok: res.ok,
    data,
    rateLimit,
    retryAfterSeconds,
  };
}

export interface LoadEventIntelligenceOptions {
  signal?: AbortSignal;
  nowMs?: number;
  bypassCache?: boolean;
  fetchFn?: typeof fetch;
}

type EventsListPayload = {
  success: boolean;
  data: {
    items: EventSummary[];
    summary: GlobalFreshnessSummary;
  };
};

/**
 * Loads ranked active events and enriches up to the top 8 with stored event detail
 * (brief snippet and claim comparisons), respecting TTL caching and rate-limit headers.
 */
export async function loadEventIntelligence(
  options: LoadEventIntelligenceOptions = {}
): Promise<EventIntelligenceResult> {
  const {
    signal,
    nowMs = Date.now(),
    bypassCache = false,
    fetchFn = fetch,
  } = options;
  const nowSeconds = Math.floor(nowMs / 1000);

  let listPayload = !bypassCache ? readCache<EventsListPayload['data']>('events_list', nowMs) : null;
  let fromCache = listPayload !== null;
  let latestRateLimit: RateLimitInfo = { limit: null, remaining: null, resetAt: null };

  if (!listPayload) {
    const listRes = await fetchJsonWithMeta<EventsListPayload>(
      '/api/events?sort=priority',
      fetchFn,
      signal,
      nowSeconds
    );
    latestRateLimit = listRes.rateLimit;

    if (listRes.status === 429) {
      throw new EventIntelligenceRateLimitError(
        listRes.retryAfterSeconds
          ? `Rate limit reached. Please retry in ${listRes.retryAfterSeconds}s.`
          : 'Rate limit reached. Please wait a moment before retrying.',
        listRes.retryAfterSeconds
      );
    }

    if (!listRes.ok || !listRes.data?.success || !Array.isArray(listRes.data.data?.items)) {
      throw new Error('Failed to load event intelligence.');
    }

    listPayload = listRes.data.data;
    writeCache('events_list', listPayload, nowMs);
    fromCache = false;
  }

  const ranked = rankActiveEvents(listPayload.items, nowSeconds);
  const topCandidates = ranked.slice(0, MAX_DETAIL_REQUESTS);

  const detailsByHash = new Map<string, EventDetailData>();
  const uncachedCandidates: EventSummary[] = [];

  for (const item of topCandidates) {
    if (!item.hash) continue;
    const cachedDetail = !bypassCache ? readCache<EventDetailData>(`event_detail:${item.hash}`, nowMs) : null;
    if (cachedDetail) {
      detailsByHash.set(item.hash, cachedDetail);
    } else {
      uncachedCandidates.push(item);
    }
  }

  let detailBudgetUsed = 0;
  let failedDetails = 0;
  let rateLimited = false;

  // Respect X-RateLimit-Remaining from the list response before issuing detail GETs.
  let maxAllowedUncached = uncachedCandidates.length;
  if (latestRateLimit.remaining !== null) {
    const available = Math.max(0, latestRateLimit.remaining - RATE_LIMIT_RESERVE);
    if (available < maxAllowedUncached) {
      maxAllowedUncached = available;
      rateLimited = true;
    }
  }

  const fetchTargets = uncachedCandidates.slice(0, maxAllowedUncached);

  for (let i = 0; i < fetchTargets.length; i += DETAIL_BATCH_SIZE) {
    if (signal?.aborted) break;
    const batch = fetchTargets.slice(i, i + DETAIL_BATCH_SIZE);
    detailBudgetUsed += batch.length;

    const settled = await Promise.allSettled(
      batch.map(candidate =>
        fetchJsonWithMeta<EventDetailResponse>(
          `/api/events/${encodeURIComponent(candidate.hash)}`,
          fetchFn,
          signal,
          nowSeconds
        )
      )
    );

    let batchHitRateLimit = false;
    for (let j = 0; j < settled.length; j++) {
      const result = settled[j];
      const hash = batch[j].hash;
      if (result.status === 'fulfilled') {
        const res = result.value;
        if (res.rateLimit.remaining !== null) {
          latestRateLimit = res.rateLimit;
        }
        if (res.status === 429) {
          rateLimited = true;
          batchHitRateLimit = true;
          continue;
        }
        if (res.ok && res.data?.success && res.data.data) {
          detailsByHash.set(hash, res.data.data);
          writeCache(`event_detail:${hash}`, res.data.data, nowMs);
        } else {
          failedDetails++;
        }
      } else {
        failedDetails++;
      }
    }

    if (batchHitRateLimit) break;
    if (latestRateLimit.remaining !== null && latestRateLimit.remaining <= RATE_LIMIT_RESERVE) {
      if (i + DETAIL_BATCH_SIZE < fetchTargets.length) {
        rateLimited = true;
      }
      break;
    }
  }

  const items = ranked.map(ev => buildIntelligenceItem(ev, detailsByHash.get(ev.hash) ?? null));

  return {
    items,
    summary: listPayload.summary ?? null,
    detailBudgetUsed,
    failedDetails,
    rateLimited,
    fromCache,
    rateLimit: latestRateLimit,
  };
}
