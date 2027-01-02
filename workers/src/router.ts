/**
 * Request Router — Phase 0 (Canonical)
 *
 * PUBLIC:
 *   GET  /api/v1/health
 *   GET  /api/v1/feed
 *   GET  /api/v1/search
 *   GET  /api/v1/preferences
 *   POST /api/v1/preferences
 *   GET  /api/v1/saved
 *   POST /api/v1/saved
 *   DELETE /api/v1/saved/:id
 *   POST /api/v1/hide
 *
 * INTERNAL:
 *   POST /internal/v1/articles
 *   POST /internal/v1/events
 *   POST /internal/v1/ai-jobs
 *   POST /internal/v1/pipeline-log
 */

import { getEventFreshness } from "./utils/freshness";
import { searchEvents, checkWordMatchBudget, SEARCH_MIN_QUERY, SEARCH_MAX_QUERY, SEARCH_MAX_PER_WINDOW } from './utils/search-events';
import type {
  Env, ApiResponse, ArticleRaw, FeedItem, EventBrief, EventBriefMetadata,
  EventBriefAttempt, EventBriefAttemptStatus, EventBriefFailureClass, EventBriefRow,
  ChangeSummary, NarrativeDelta, NarrativeDeltaMetadata, ClaimComparison, ClaimComparisonMetadata,
  FollowTargetType
} from './types';
import { NotFoundError, BadRequestError, ForbiddenError, PayloadTooLargeError, WriteRateLimitError } from './utils/errors';
import { authenticate, authenticateInternal, requireScopes, requireAuthenticatedUser, AuthContext } from './middleware/auth';
import { applyPublicRateLimit, applyPublicReadRateLimit, applyInternalRateLimit, applyClientRateLimit, rateLimitHeaders } from './middleware/rate-limit';
import { applyCors, handleCorsPreflight } from './middleware/cors';
import { withSecurityHeaders } from './utils/security-headers';
import { parseBody } from './middleware/body-limit';
import { createDbClient } from './db/client';
import { withCache, generateCacheKey, getCache } from './utils/cache';
import {
  EVENTS_CACHE_TTL_SECONDS,
  attachLeadImages,
  eventsShapeKey,
  filterEventsPayload,
  isDefaultShape,
  isPrecomputedShape,
  loadLeadImages,
  type EventsPayload,
  type EventsShape,
  EVENTS_BUNDLE_KEY,
  eventsFromBundle,
  type EventsBundle,
} from './utils/events-cache';
import { sanitizeArticleImageFields } from './utils/article-image';
import { decodeArticleTextFields, stripHtml } from './utils/html-entities';
import { requireString, optionalString, optionalNumber, parseBoundedIntParam } from './middleware/validate';
import { computeArticleFingerprint, generateAndSaveEventBrief, parseStoredEventBrief } from './tasks/brief-generator';
import { generateAndSaveNarrativeDelta } from './tasks/narrative-delta-generator';
import { generateAndSaveClaimComparisons } from './tasks/claim-comparison-generator';
import { capSeverity } from './utils/severity';
import { explainEvent } from './tasks/explain-generator';
import { categoryForTopics, eventCategory } from './utils/categories';
import { evaluateHealth, deploymentInfo, type HealthSnapshot } from './utils/health';
import { findRelatedEvents } from './utils/related-events';

// ─── Cache TTLs ───────────────────────────────────────────

// The free plan allows 1,000 KV writes a day and every cache miss costs one. The data behind
// these routes only changes when the hourly pipeline run (or an admin action) writes it, so a
// TTL shorter than that hour rewrites the same value over and over. A page can be up to an
// hour behind.
/** Public feed pages: one key per distinct query. */
const FEED_CACHE_TTL_SECONDS = 3600;
/** Article and event detail: one key per id or hash. An event's key is also deleted when its brief is regenerated. */
const DETAIL_CACHE_TTL_SECONDS = 3600;
/** Topics and sources: one key each. `last_fetched_at` in the sources list moves once an hour. */
const LIST_CACHE_TTL_SECONDS = 3600;
/** The feed's text filter looks at this many of the newest articles. */
const FEED_TEXT_SCAN = 2_000;
/** Per visitor per rate-limit window. The box sends as the visitor types, so above the search page's. */
const FEED_TEXT_MAX_PER_WINDOW = 20;

// ─── Response Helpers ─────────────────────────────────────

function json<T>(data: ApiResponse<T>, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extraHeaders };
  return new Response(JSON.stringify(data), { status, headers });
}

function success<T>(data: T, status = 200, extraHeaders?: Record<string, string>): Response {
  return json({ success: true, data }, status, extraHeaders);
}

function error(message: string, status = 400, extraHeaders?: Record<string, string>): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extraHeaders };
  return new Response(JSON.stringify({ success: false, error: message }), { status, headers });
}

// @ts-ignore: Intentionally preserved per contract but currently unused
function internalError(err: unknown, extraHeaders?: Record<string, string>): Response {
  console.error('Internal Server Error:', err);
  return error('Internal Server Error', 500, extraHeaders);
}

// ─── Helpers ──────────────────────────────────────────────

async function buildFeedItemsBatch(db: ReturnType<typeof createDbClient>, articles: ArticleRaw[]): Promise<FeedItem[]> {
  if (articles.length === 0) return [];
  const articleIds = articles.map(a => a.id);
  const sourceIds = articles.map(a => a.source_id);

  const [intelligenceMap, sourcesMap] = await Promise.all([
    db.getIntelligenceBatch(articleIds),
    db.getSourcesBatch(sourceIds)
  ]);

  return articles.map(article => {
    const intelligence = intelligenceMap.get(article.id) ?? { topics: [], events: [] };
    const decoded = decodeArticleTextFields(article);
    return sanitizeArticleImageFields({
      id: decoded.id,
      external_id: decoded.external_id,
      title: decoded.title,
      summary: decoded.summary,
      url: decoded.url,
      source: sourcesMap.get(decoded.source_id) ?? 'unknown',
      published_at: decoded.published_at,
      category: categoryForTopics(intelligence.topics),
      topics: intelligence.topics,
      events: intelligence.events,
      image_url: decoded.image_url,
      image_credit: decoded.image_credit,
    });
  });
}

// ─── Public Handlers ──────────────────────────────────────

async function handleHealth(_request: Request, env: Env, rateHeaders: Record<string, string>): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  let snapshot: HealthSnapshot | null = null;
  try {
    snapshot = await createDbClient(env).getHealthSnapshot();
  } catch (err) {
    console.error(JSON.stringify({ msg: 'health_snapshot_failed', error: err instanceof Error ? err.name : 'unknown' }));
  }
  const report = evaluateHealth(snapshot, now);
  const body = {
    ...report,
    version: env.VERSION ?? '0.8.0',
    deployment: deploymentInfo(env.CF_VERSION_METADATA),
    timestamp: now,
    environment: env.ENVIRONMENT ?? 'development',
  };
  const healthy = report.status === 'healthy';
  return json({ success: healthy, data: body }, healthy ? 200 : 503, { ...rateHeaders, 'Cache-Control': 'no-store' });
}
async function handleGetArticleDetail(_request: Request, env: Env, id: number): Promise<Response> {
  const cacheKey = generateCacheKey('article_detail', { id });

  const article = await withCache(
    cacheKey,
    async () => {
      const detail = await createDbClient(env).getArticleDetailById(id);
      return detail ? decodeArticleTextFields(detail) : null;
    },
    env,
    DETAIL_CACHE_TTL_SECONDS
  );

  if (!article) {
    throw new NotFoundError('Article not found');
  }

  // Re-validate after the cache read so a revoked image host takes effect immediately.
  return success(sanitizeArticleImageFields(article));
}


async function handleGetEvents(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const freshness = url.searchParams.get('freshness');
  const severity = url.searchParams.get('severity');
  const sort = url.searchParams.get('sort');

  if (freshness && !['developing', 'active', 'stale'].includes(freshness)) {
    throw new BadRequestError('Invalid freshness filter');
  }
  if (severity && !['critical', 'high', 'warning', 'medium', 'info', 'low'].includes(severity)) {
    throw new BadRequestError('Invalid severity filter');
  }
  if (sort && !['priority', 'recent', 'coverage'].includes(sort)) {
    throw new BadRequestError('Invalid sort parameter');
  }

  const min_articles = parseBoundedIntParam(url.searchParams, 'min_articles', {
    defaultValue: 0,
    min: 0,
  });

  // Public requests are served from KV only (the hourly pipeline run precomputes
  // 18 shapes, utils/events-cache.ts: the default in its own key, the others in one
  // bundle); the payload is the same for every visitor.
  // A stored value is served however old it is. Any other valid shape is derived
  // in memory from the default shape's value, so no request path reads D1 except
  // the default shape's fallback on a KV miss.
  const shape: EventsShape = {
    freshness: (freshness as EventsShape['freshness']) ?? undefined,
    severity: severity ?? undefined,
    sort: (sort as EventsShape['sort']) ?? undefined,
  };
  const isDefault = min_articles === 0 && isDefaultShape(shape);

  if (!isDefault && min_articles === 0 && isPrecomputedShape(shape)) {
    const bundle = await getCache<EventsBundle>(EVENTS_BUNDLE_KEY, env);
    const cached = bundle && eventsFromBundle(bundle, shape);
    if (cached) return success(cached);
  }

  const base = await getDefaultEventsPayload(env);
  return success(isDefault ? base : filterEventsPayload(base, shape, min_articles));
}

/** The default shape's value: KV, else (the only D1 read) the SQL fallback, written back to KV. */
async function getDefaultEventsPayload(env: Env): Promise<EventsPayload> {
  const now = Math.floor(Date.now() / 1000);
  return withCache<EventsPayload>(
    eventsShapeKey({}),
    async () => {
      const dbResult = await createDbClient(env).getActiveEvents(now, {});
      // One more statement for the lead images of all listed events (none if there are none).
      const images = await loadLeadImages(env, dbResult.items.map(e => e.id));
      return {
        items: attachLeadImages(dbResult.items.map(e => ({
          ...e,
          category: eventCategory(e.title),
          freshness: getEventFreshness(e.last_published_at, e.article_count, now)
        })), images) as EventsPayload['items'],
        summary: dbResult.summary,
        generated_at: now,
      };
    },
    env,
    EVENTS_CACHE_TTL_SECONDS
  );
}

async function handleGetEvent(_request: Request, env: Env, hash: string): Promise<Response> {
  const cacheKey = generateCacheKey('event_detail', { hash });

  const eventDetail = await withCache(
    cacheKey,
    () => createDbClient(env).getEventDetailByHash(hash),
    env,
    DETAIL_CACHE_TTL_SECONDS
  );

  if (!eventDetail) {
    throw new NotFoundError('Event not found');
  }

  const now = Math.floor(Date.now() / 1000);
  const db = createDbClient(env);
  // Independent reads run together: each round trip to D1 adds to the response time.
  const eventId = eventDetail.event.id;
  const currentArticleIds = eventDetail.articles.map((a) => a.id);
  const briefState = eventId
    ? db
        .getEventBriefState(eventId, (row) =>
          parseStoredEventBrief(row.content, briefGroundingArticleIds(row, currentArticleIds))
        )
        .catch(() => null)
    : Promise.resolve(null);
  const items = await buildFeedItemsBatch(db, eventDetail.articles);

  // Accumulate unique topics while parsing extracted_entities for articles.
  // This is a single pass — no additional DB queries.
  const seenTopics = new Set<string>();
  const itemsWithEntities = items.map((item, index) => {
    let entities: { topics?: string[]; events?: { title: string; description: string; severity: string }[] } | undefined;
    const raw = eventDetail.articles[index].extracted_entities;
    if (raw) {
      try {
        entities = JSON.parse(raw);
      } catch (_e) {}
    }
    if (entities?.topics) {
      for (const t of entities.topics) {
        if (typeof t === 'string' && t.trim()) {
          seenTopics.add(t.trim());
        }
      }
    }
    return {
      ...item,
      ...(entities ? { extracted_entities: entities } : {})
    };
  });

  // Freshness: post-cache, uses coverage.last_published_at (MAX(a.published_at))
  const freshness = getEventFreshness(
    eventDetail.coverage.last_published_at,
    eventDetail.coverage.total_articles,
    now
  );

  // Intelligence: all derived from already-fetched data, zero additional queries.
  const unique_topics = Array.from(seenTopics).sort();
  const { first_published_at, last_published_at, total_articles, sources } = eventDetail.coverage;

  let days_active: number | null = null;
  let coverage_density: number | null = null;
  if (first_published_at !== null && last_published_at !== null) {
    days_active = Math.max(1, Math.ceil((last_published_at - first_published_at) / 86400));
    coverage_density = Math.round((total_articles / days_active) * 10) / 10;
  }

  const top_source: string | null = sources.length > 0
    ? sources.reduce((best, s) => s.article_count > best.article_count ? s : best, sources[0]).name
    : null;

  const intelligence = {
    topic_count: unique_topics.length,
    unique_topics,
    days_active,
    coverage_density,
    top_source,
  };

  // Phase 9 & 10: Grounded AI Event Brief, Narrative Delta & Cross-Source Intelligence
  let brief: EventBrief | null = null;
  let brief_metadata: EventBriefMetadata | null = null;
  let latest_attempt: EventBriefAttempt | null = null;
  let narrative_delta: NarrativeDelta | null = null;
  let narrative_delta_metadata: NarrativeDeltaMetadata | null = null;
  let claim_comparisons: ClaimComparison[] = [];
  let claim_comparison_metadata: ClaimComparisonMetadata | null = null;
  let change_summary: ChangeSummary | null = null;

  const state = await briefState;
  if (eventId && state) {
    try {
      const { latestAttempt, served } = state;

      const currentFingerprint = await computeArticleFingerprint(eventId, eventDetail.articles);

      if (latestAttempt) {
        latest_attempt = toLatestBriefAttempt(latestAttempt);
      }

      const selectedCompleted: EventBriefRow | null = served?.row ?? null;
      brief = served?.parsed ?? null;

      if (selectedCompleted && brief) {
        const is_stale = selectedCompleted.article_fingerprint !== currentFingerprint;
        const unincorporated_article_count = Math.max(
          0,
          eventDetail.coverage.total_articles - selectedCompleted.article_count
        );

        brief_metadata = {
          version: selectedCompleted.version,
          status: 'completed',
          // updated_at: the row is created as a 'generating' lease and completed later.
          generated_at: selectedCompleted.updated_at,
          model: selectedCompleted.model,
          article_fingerprint: selectedCompleted.article_fingerprint,
          article_count: selectedCompleted.article_count,
          source_count: selectedCompleted.source_count,
          is_stale,
          unincorporated_article_count,
        };

        change_summary = {
          has_changed: is_stale,
          article_delta: eventDetail.coverage.total_articles - selectedCompleted.article_count,
          source_delta: eventDetail.coverage.total_sources - selectedCompleted.source_count,
          latest_activity_at: eventDetail.coverage.last_published_at,
        };

        const deltaRead = selectedCompleted.version >= 2
          ? db.getNarrativeDelta(eventId, selectedCompleted.version).catch(() => null)
          : Promise.resolve(null);
        const claimsRead = db.getClaimComparisons(eventId, selectedCompleted.version).catch(() => null);

        // Phase 10: Narrative Delta (only for Version >= 2)
        if (selectedCompleted.version >= 2) {
          try {
            const deltaRow = await deltaRead;
            if (deltaRow && deltaRow.status === 'completed') {
              narrative_delta = JSON.parse(deltaRow.content) as NarrativeDelta;
              narrative_delta_metadata = {
                previous_version: deltaRow.previous_version,
                current_version: deltaRow.current_version,
                status: 'completed',
                model: deltaRow.model,
                generated_at: deltaRow.created_at,
                article_fingerprint: deltaRow.article_fingerprint,
              };
            } else if (deltaRow) {
              narrative_delta_metadata = {
                previous_version: deltaRow.previous_version,
                current_version: deltaRow.current_version,
                status: deltaRow.status,
                model: deltaRow.model,
                generated_at: deltaRow.created_at,
                article_fingerprint: deltaRow.article_fingerprint,
              };
            }
          } catch (_deltaErr) {
            narrative_delta = null;
          }
        }

        // Phase 10: Claim Comparisons
        try {
          const compRow = await claimsRead;
          if (compRow && compRow.status === 'completed') {
            claim_comparisons = JSON.parse(compRow.content) as ClaimComparison[];
            claim_comparison_metadata = {
              version: compRow.version,
              status: 'completed',
              model: compRow.model,
              generated_at: compRow.created_at,
              claim_count: claim_comparisons.length,
              article_fingerprint: compRow.article_fingerprint,
            };
          } else if (compRow) {
            claim_comparison_metadata = {
              version: compRow.version,
              status: compRow.status,
              model: compRow.model,
              generated_at: compRow.created_at,
              claim_count: 0,
              article_fingerprint: compRow.article_fingerprint,
            };
          }
        } catch (_compErr) {
          claim_comparisons = [];
        }
      }

      if (!brief && latestAttempt && latestAttempt.status !== 'completed') {
        brief_metadata = {
          version: latestAttempt.version,
          status: latestAttempt.status,
          generated_at: latestAttempt.created_at,
          model: latestAttempt.model,
          article_fingerprint: latestAttempt.article_fingerprint,
          article_count: latestAttempt.article_count,
          source_count: latestAttempt.source_count,
          is_stale: false,
          unincorporated_article_count: 0,
        };
      }
    } catch (_briefErr) {
      // Graceful degradation if tables do not exist or query fails
    }
  }

  return success({
    event: {
      ...eventDetail.event,
      severity: capSeverity(eventDetail.event.severity, eventDetail.coverage.total_sources),
      category: eventCategory(eventDetail.event.title, unique_topics),
      freshness,
      last_published_at: eventDetail.coverage.last_published_at,
    },
    coverage: eventDetail.coverage,
    intelligence,
    brief,
    brief_metadata,
    latest_attempt,
    narrative_delta,
    narrative_delta_metadata,
    claim_comparisons,
    claim_comparison_metadata,
    change_summary,
    articles: itemsWithEntities,
  });
}

function classifyBriefAttemptError(
  status: EventBriefAttemptStatus,
  errorMessage: string | null
): EventBriefFailureClass | null {
  if (status === 'completed' || status === 'generating') {
    return null;
  }
  const normalized = (errorMessage ?? '').toLowerCase();
  if (/quota|resource_exhausted|daily limit/.test(normalized)) {
    return 'quota_exhausted';
  }
  if (/rate[_ -]?limit|\b429\b/.test(normalized)) {
    return 'rate_limited';
  }
  if (status === 'deferred' || /models_unavailable|cooldown|unavailable/.test(normalized)) {
    return 'model_unavailable';
  }
  if (/validation|grounding|schema|invalid .*structure|json|parse/.test(normalized)) {
    return 'validation_error';
  }
  if (/http 5\d\d|timeout|network|fetch|upstream|gemini api|\b50[0-9]\b/.test(normalized)) {
    return 'upstream_error';
  }
  return 'generation_failed';
}

/**
 * Article IDs a stored brief may cite: the IDs saved on its own row (the set it was strictly
 * validated against when generated) plus the event's current article list. The current list
 * alone is capped and changes as coverage grows, so it could reject a brief that was valid
 * when generated. Malformed stored IDs fall back to the current list only.
 */
function briefGroundingArticleIds(row: EventBriefRow, currentArticleIds: readonly number[]): Set<number> {
  const ids = new Set(currentArticleIds);
  try {
    const stored: unknown = JSON.parse(row.article_ids);
    if (Array.isArray(stored)) {
      for (const id of stored) {
        if (Number.isInteger(id)) ids.add(id);
      }
    }
  } catch {
    // Keep the current article IDs only.
  }
  return ids;
}

function toLatestBriefAttempt(row: EventBriefRow): EventBriefAttempt {
  return {
    version: row.version,
    status: row.status,
    attempted_at: row.updated_at || row.created_at,
    article_fingerprint: row.article_fingerprint,
    article_count: row.article_count,
    source_count: row.source_count,
    error_class: classifyBriefAttemptError(row.status, row.error_message),
  };
}

async function handleGenerateEventBrief(_request: Request, env: Env, hash: string): Promise<Response> {
  const db = createDbClient(env);
  const eventDetail = await db.getEventDetailByHash(hash);
  if (!eventDetail || !eventDetail.event.id) {
    throw new NotFoundError('Event not found');
  }

  const previousBrief = await db.getLatestCompletedEventBrief(eventDetail.event.id);

  const briefRow = await generateAndSaveEventBrief(
    env,
    {
      id: eventDetail.event.id,
      hash,
      title: eventDetail.event.title,
      description: eventDetail.event.description,
      severity: eventDetail.event.severity,
    },
    eventDetail.articles
  );

  // Generate Narrative Delta if Version >= 2 and previous brief completed
  if (previousBrief && previousBrief.status === 'completed' && previousBrief.version < briefRow.version) {
    await generateAndSaveNarrativeDelta(
      env,
      {
        id: eventDetail.event.id,
        hash,
        title: eventDetail.event.title,
        description: eventDetail.event.description,
        severity: eventDetail.event.severity,
      },
      previousBrief,
      briefRow,
      eventDetail.articles
    ).catch(() => null);
  }

  // Generate Cross-Source Claim Comparisons
  await generateAndSaveClaimComparisons(
    env,
    {
      id: eventDetail.event.id,
      hash,
      title: eventDetail.event.title,
      description: eventDetail.event.description,
      severity: eventDetail.event.severity,
    },
    briefRow,
    eventDetail.articles
  ).catch(() => null);

  // Invalidate cached event detail
  const cacheKey = generateCacheKey('event_detail', { hash });
  try {
    await env.CACHE?.delete(cacheKey);
  } catch (_e) {}

  const parsedBrief = JSON.parse(briefRow.content);
  return success({
    brief: parsedBrief,
    brief_metadata: {
      version: briefRow.version,
      status: briefRow.status,
      // updated_at, as in the GET handler: the row is created as a 'generating' lease and completed later.
      generated_at: briefRow.updated_at,
      model: briefRow.model,
      article_fingerprint: briefRow.article_fingerprint,
      article_count: briefRow.article_count,
      source_count: briefRow.source_count,
      is_stale: false,
      unincorporated_article_count: 0,
    },
    latest_attempt: toLatestBriefAttempt(briefRow),
  }, 200);
}

async function handleFeed(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const limit = parseBoundedIntParam(url.searchParams, 'limit', {
    defaultValue: 20,
    min: 1,
    max: 100,
    clampMax: true,
  });
  const offset = parseBoundedIntParam(url.searchParams, 'offset', {
    defaultValue: 0,
    min: 0,
  });
  const sourceId = parseBoundedIntParam(url.searchParams, 'source_id', {
    min: 1,
  });
  const q = url.searchParams.get('q');
  const topic = url.searchParams.get('topic');
  const topicsParam = url.searchParams.get('topics');
  const sourceNamesParam = url.searchParams.get('source_names');

  const topics = topicsParam ? topicsParam.split(',').map(s => s.trim()).filter(Boolean) : undefined;
  const sourceNames = sourceNamesParam ? sourceNamesParam.split(',').map(s => s.trim()).filter(Boolean) : undefined;

  const cacheKey = generateCacheKey('feed', {
    limit,
    offset,
    sourceId,
    q: q ?? undefined,
    topic: topic ?? undefined,
    topics: topics ? topics.join(',') : undefined,
    sourceNames: sourceNames ? sourceNames.join(',') : undefined
  });

  const load = async () => {
    const db = createDbClient(env);
    const res = await db.listArticles({
      newest: q ? FEED_TEXT_SCAN : undefined,
      limit, offset,
      source_id: sourceId,
      source_names: sourceNames,
      q: q ? q.slice(0, 100) : undefined, // Safe truncation
      topic_slug: topic ? topic.slice(0, 100) : undefined,
      topics,
      status: 'processed',
    });
    const items = await buildFeedItemsBatch(db, res.articles);
    return { total: res.total, items };
  };

  // Typed text makes an endless number of cache keys, each a KV write: those answers are not
  // stored, and count against the day's word-match budget instead.
  let result: Awaited<ReturnType<typeof load>>;
  if (q) {
    await checkWordMatchBudget(env);
    result = await load();
  } else {
    result = await withCache(cacheKey, load, env, FEED_CACHE_TTL_SECONDS);
  }

  return success({
    meta: {
      limit,
      offset,
      total: result.total,
    },
    // Re-validate after the cache read so a revoked image host takes effect immediately.
    items: result.items.map(item => sanitizeArticleImageFields(item)),
  });
}

async function handleGetTopics(_request: Request, env: Env): Promise<Response> {
  const cacheKey = generateCacheKey('topics', {});
  const topics = await withCache(
    cacheKey,
    () => createDbClient(env).listTopics(),
    env,
    LIST_CACHE_TTL_SECONDS
  );
  return success(topics);
}

async function handleGetSources(_request: Request, env: Env): Promise<Response> {
  const cacheKey = generateCacheKey('sources', {});
  const sources = await withCache(
    cacheKey,
    () => createDbClient(env).listSourcesForApi(),
    env,
    LIST_CACHE_TTL_SECONDS
  );
  return success(sources);
}

const PRIVATE_NO_CACHE_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-cache, no-store, must-revalidate',
  Vary: 'Cookie, X-Authenticated-User-Id',
};

// ─── Suggestion box ───────────────────────────────────────

const SUGGESTION_KINDS = ['idea', 'bug', 'other'] as const;
const SUGGESTION_MIN_LENGTH = 5;
const SUGGESTION_MAX_LENGTH = 500;
/** Per client, per hour. */
const SUGGESTION_RATE_WINDOW_SECONDS = 3600;
const SUGGESTION_RATE_MAX = 3;

/**
 * Store one suggestion: message and kind only (no IP, email or user id).
 * Error messages here are fixed strings; the message text is never logged.
 */
async function handleCreateSuggestion(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await parseBody<unknown>(request, false, env);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) throw err;
    throw new BadRequestError('Invalid JSON body');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  const { message: rawMessage, kind: rawKind = 'other' } = body as { message?: unknown; kind?: unknown };

  if (typeof rawMessage !== 'string') throw new BadRequestError('message is required');
  const message = stripHtml(rawMessage);
  if (message.length < SUGGESTION_MIN_LENGTH || message.length > SUGGESTION_MAX_LENGTH) {
    throw new BadRequestError(`message must be ${SUGGESTION_MIN_LENGTH} to ${SUGGESTION_MAX_LENGTH} characters`);
  }
  if (typeof rawKind !== 'string' || !(SUGGESTION_KINDS as readonly string[]).includes(rawKind)) {
    throw new BadRequestError(`kind must be one of: ${SUGGESTION_KINDS.join(', ')}`);
  }

  await createDbClient(env).createSuggestion(message, rawKind);
  return success({ received: true }, 201, { 'Cache-Control': 'no-store' });
}

async function handleGetPreferences(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const url = new URL(request.url);
  const clientUserId = url.searchParams.get('user_id');
  if (clientUserId && clientUserId !== userId) throw new ForbiddenError('User ID mismatch');

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const prefs = await db.getUserPreferences(userId);
  if (!prefs) {
    return success({
      user_id: userId,
      preferred_topics: [],
      preferred_sources: [],
      digest_frequency: 'daily',
      email: null,
    }, 200, PRIVATE_NO_CACHE_HEADERS);
  }

  return success({
    user_id: prefs.user_id,
    preferred_topics: prefs.preferred_topics ? JSON.parse(prefs.preferred_topics) : [],
    preferred_sources: prefs.preferred_sources ? JSON.parse(prefs.preferred_sources) : [],
    digest_frequency: prefs.digest_frequency,
    email: prefs.email,
  }, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handlePostPreferences(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = await parseBody<{
    user_id?: string;
    preferred_topics?: string[];
    preferred_sources?: string[];
    digest_frequency?: string;
    email?: string;
  }>(request, false, env);

  if (body.user_id && body.user_id !== userId) throw new ForbiddenError('User ID mismatch');

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const prefs = await db.upsertUserPreferences({
    user_id: userId,
    preferred_topics: body.preferred_topics ? JSON.stringify(body.preferred_topics) : null,
    preferred_sources: body.preferred_sources ? JSON.stringify(body.preferred_sources) : null,
    digest_frequency: body.digest_frequency ?? 'daily',
    email: body.email ?? null,
  });

  return success({
    user_id: prefs.user_id,
    preferred_topics: prefs.preferred_topics ? JSON.parse(prefs.preferred_topics) : [],
    preferred_sources: prefs.preferred_sources ? JSON.parse(prefs.preferred_sources) : [],
    digest_frequency: prefs.digest_frequency,
    email: prefs.email,
  }, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handleGetSaved(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const url = new URL(request.url);
  const clientUserId = url.searchParams.get('user_id');
  if (clientUserId && clientUserId !== userId) throw new ForbiddenError('User ID mismatch');

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const saved = await db.listSavedArticles(userId);
  return success(saved, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handlePostSaved(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = await parseBody<{
    user_id?: string;
    article_raw_id: number;
    note?: string;
  }>(request, false, env);

  if (body.user_id && body.user_id !== userId) throw new ForbiddenError('User ID mismatch');

  const articleRawId = requireString(String(body.article_raw_id), 'article_raw_id');

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const saved = await db.createSavedArticle(userId, parseInt(articleRawId, 10), body.note);
  return success(saved, 201, PRIVATE_NO_CACHE_HEADERS);
}

async function handleDeleteSaved(request: Request, env: Env, auth: AuthContext, id: number): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const url = new URL(request.url);
  const clientUserId = url.searchParams.get('user_id');
  if (clientUserId && clientUserId !== userId) throw new ForbiddenError('User ID mismatch');

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const deleted = await db.deleteSavedArticle(id, userId);
  if (!deleted) throw new NotFoundError('Saved article not found');
  return success({ deleted: true }, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handleHide(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = await parseBody<{
    user_id?: string;
    article_raw_id: number;
    reason?: string;
  }>(request, false, env);

  if (body.user_id && body.user_id !== userId) throw new ForbiddenError('User ID mismatch');

  const articleRawId = requireString(String(body.article_raw_id), 'article_raw_id');

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const hidden = await db.createHiddenStory(userId, parseInt(articleRawId, 10), body.reason);
  return success(hidden, 201, PRIVATE_NO_CACHE_HEADERS);
}

/** Cap lead-image lookups per page so ?limit=50 cannot scale D1 image row reads past a 20-item page. */
const MAX_FEED_LEAD_IMAGE_IDS = 20;

/** Attaches lead image fields (same batched selection rule as /api/v1/events) to paginated feed items. */
async function withEventLeadImages<T extends { items: { id: number }[] }>(env: Env, result: T): Promise<T> {
  const images = await loadLeadImages(env, result.items.slice(0, MAX_FEED_LEAD_IMAGE_IDS).map(item => item.id));
  return { ...result, items: attachLeadImages(result.items, images) };
}

async function handlePersonalizedFeed(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const url = new URL(request.url);
  const clientUserId = url.searchParams.get('user_id');
  if (clientUserId && clientUserId !== userId) {
    throw new ForbiddenError('User ID mismatch');
  }

  const limit = parseBoundedIntParam(url.searchParams, 'limit', {
    defaultValue: 20,
    min: 1,
    max: 50,
  });
  const offset = parseBoundedIntParam(url.searchParams, 'offset', {
    defaultValue: 0,
    min: 0,
  });

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const now = Math.floor(Date.now() / 1000);
  const result = await withEventLeadImages(env, await db.getPersonalizedFeedEvents(userId, now, { limit, offset }));

  return success(result, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handleSinceLastSeenFeed(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const url = new URL(request.url);
  const clientUserId = url.searchParams.get('user_id');
  if (clientUserId && clientUserId !== userId) {
    throw new ForbiddenError('User ID mismatch');
  }

  const limit = parseBoundedIntParam(url.searchParams, 'limit', {
    defaultValue: 20,
    min: 1,
    max: 50,
  });
  const offset = parseBoundedIntParam(url.searchParams, 'offset', {
    defaultValue: 0,
    min: 0,
  });

  const db = createDbClient(env);
  const now = Math.floor(Date.now() / 1000);
  const result = await withEventLeadImages(env, await db.getSinceLastSeenEvents(userId, now, { limit, offset }));

  return success(result, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handleAckSeen(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  let body: Record<string, unknown> = {};
  try {
    body = await parseBody<Record<string, unknown>>(request, false, env);
  } catch {
    // Empty body is valid and standard for ack-seen
  }

  if (body.user_id && body.user_id !== userId) {
    throw new ForbiddenError('User ID mismatch');
  }

  const db = createDbClient(env);
  const acknowledged_through = await db.markFeedCaughtUp(userId);

  return success({ acknowledged_through }, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handleReadEvent(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = await parseBody<{
    user_id?: string;
    event_id?: number | string;
    event_hash?: string;
  }>(request, false, env);

  if (body.user_id && body.user_id !== userId) {
    throw new ForbiddenError('User ID mismatch');
  }

  let eventId: number | undefined;
  const db = createDbClient(env);

  if (body.event_id !== undefined) {
    const parsed = typeof body.event_id === 'number' ? body.event_id : parseInt(String(body.event_id), 10);
    if (isNaN(parsed) || parsed <= 0) {
      throw new BadRequestError('event_id must be a positive integer');
    }
    eventId = parsed;
  } else if (body.event_hash) {
    const hash = requireString(body.event_hash, 'event_hash').trim();
    const event = await db.getEventByHash(hash);
    if (!event) {
      throw new NotFoundError(`Event not found: ${hash}`);
    }
    eventId = event.id;
  } else {
    throw new BadRequestError('event_id or event_hash is required');
  }

  const result = await db.markEventRead(userId, eventId);
  return success(result, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handleGetFollows(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const url = new URL(request.url);
  const clientUserId = url.searchParams.get('user_id');
  if (clientUserId && clientUserId !== userId) throw new ForbiddenError('User ID mismatch');

  const targetTypeParam = url.searchParams.get('target_type');
  let targetType: FollowTargetType | undefined;
  if (targetTypeParam) {
    if (targetTypeParam !== 'topic' && targetTypeParam !== 'event' && targetTypeParam !== 'source') {
      throw new BadRequestError("Invalid target_type. Must be 'topic', 'event', or 'source'");
    }
    targetType = targetTypeParam as FollowTargetType;
  }

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const follows = await db.listUserFollows(userId, targetType);
  return success(follows, 200, PRIVATE_NO_CACHE_HEADERS);
}

async function handlePostFollow(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = await parseBody<{
    user_id?: string;
    target_type: string;
    target_id: string;
  }>(request, false, env);

  if (body.user_id && body.user_id !== userId) {
    throw new ForbiddenError('User ID mismatch');
  }

  const targetType = requireString(body.target_type, 'target_type');
  const targetId = requireString(body.target_id, 'target_id').trim();

  if (targetType !== 'topic' && targetType !== 'event' && targetType !== 'source') {
    throw new BadRequestError("Invalid target_type. Must be 'topic', 'event', or 'source'");
  }

  if (!targetId) {
    throw new BadRequestError('target_id must not be empty');
  }

  const db = createDbClient(env);

  // Canonical target validation
  if (targetType === 'topic') {
    const topic = await db.getTopicBySlug(targetId);
    if (!topic) {
      throw new NotFoundError(`Topic not found: ${targetId}`);
    }
  } else if (targetType === 'event') {
    const event = await db.getEventByHash(targetId);
    if (!event) {
      throw new NotFoundError(`Event not found: ${targetId}`);
    }
  } else if (targetType === 'source') {
    const source = await db.getSourceByName(targetId);
    if (!source) {
      const numericId = parseInt(targetId, 10);
      const sourceById = !isNaN(numericId) ? await db.getSourceById(numericId) : null;
      if (!sourceById) {
        throw new NotFoundError(`Source not found: ${targetId}`);
      }
    }
  }

  await db.getOrCreateUser(userId);
  const follow = await db.createUserFollow(userId, targetType as FollowTargetType, targetId);
  return success(follow, 201, PRIVATE_NO_CACHE_HEADERS);
}

async function handleDeleteFollow(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const url = new URL(request.url);

  let targetType = url.searchParams.get('target_type');
  let targetId = url.searchParams.get('target_id');
  const clientUserId = url.searchParams.get('user_id');
  if (clientUserId && clientUserId !== userId) {
    throw new ForbiddenError('User ID mismatch');
  }

  if (!targetType || !targetId) {
    try {
      const body = await parseBody<{
        user_id?: string;
        target_type?: string;
        target_id?: string;
      }>(request, false, env);
      if (body.user_id && body.user_id !== userId) {
        throw new ForbiddenError('User ID mismatch');
      }
      if (!targetType && body.target_type) targetType = body.target_type;
      if (!targetId && body.target_id) targetId = body.target_id;
    } catch {
      // Body may not exist for DELETE request
    }
  }

  if (!targetType || (targetType !== 'topic' && targetType !== 'event' && targetType !== 'source')) {
    throw new BadRequestError("Invalid or missing target_type. Must be 'topic', 'event', or 'source'");
  }

  if (!targetId || !targetId.trim()) {
    throw new BadRequestError('Missing target_id');
  }

  const db = createDbClient(env);
  await db.getOrCreateUser(userId);
  const deleted = await db.deleteUserFollow(userId, targetType as FollowTargetType, targetId.trim());
  return success({ deleted, target_type: targetType, target_id: targetId.trim() }, 200, PRIVATE_NO_CACHE_HEADERS);
}

// ─── Internal Handlers ────────────────────────────────────

async function handleInternalArticles(request: Request, env: Env): Promise<Response> {
  const body = await parseBody<{
    external_id: string;
    source_id: number;
    title: string;
    summary?: string;
    url: string;
    raw_content?: string;
    published_at?: number;
    language?: string;
  }>(request, true, env);

  const db = createDbClient(env);
  const existing = await db.getArticleByExternalId(body.external_id);
  if (existing) {
    throw new BadRequestError('Article with this external_id already exists');
  }

  const article = await db.createArticle({
    external_id: requireString(body.external_id, 'external_id'),
    source_id: requireString(String(body.source_id), 'source_id') as unknown as number,
    title: requireString(body.title, 'title'),
    summary: optionalString(body.summary) ?? null,
    url: requireString(body.url, 'url'),
    raw_content: optionalString(body.raw_content) ?? null,
    published_at: optionalNumber(body.published_at) ?? null,
    language: optionalString(body.language) ?? 'en',
    status: 'pending',
    // Manual ingestion is image-free; caller-supplied image fields are ignored.
    image_url: null,
    image_credit: null,
  });

  const { image_url: _imageUrl, image_credit: _imageCredit, ...created } = article;
  return success(created, 201);
}

async function handleInternalEvents(request: Request, env: Env): Promise<Response> {
  const body = await parseBody<{
    event_hash: string;
    title: string;
    description?: string;
    severity?: string;
    started_at?: number;
  }>(request, true, env);

  const now = Math.floor(Date.now() / 1000);
  const result = await env.DB.prepare(
    `INSERT INTO events (event_hash, title, description, severity, started_at, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(event_hash) DO UPDATE SET
       title = excluded.title,
       description = excluded.description,
       severity = excluded.severity
     RETURNING *`
  )
    .bind(
      requireString(body.event_hash, 'event_hash'),
      requireString(body.title, 'title'),
      optionalString(body.description) ?? null,
      optionalString(body.severity) ?? 'info',
      optionalNumber(body.started_at) ?? now,
      now
    )
    .first();

  return success(result, 201);
}

async function handleInternalAiJobs(request: Request, env: Env): Promise<Response> {
  const body = await parseBody<{
    article_raw_id?: number;
    job_type: string;
    model?: string;
  }>(request, true, env);

  const db = createDbClient(env);
  const job = await db.createAiJob({
    article_raw_id: optionalNumber(body.article_raw_id) ?? null,
    job_type: requireString(body.job_type, 'job_type'),
    model: optionalString(body.model) ?? null,
    status: 'queued',
  });

  return success(job, 201);
}

async function handleInternalPipelineLog(request: Request, env: Env): Promise<Response> {
  const body = await parseBody<{
    job_type: string;
    status: string;
    payload?: string;
    result?: string;
    error_message?: string;
  }>(request, true, env);

  const db = createDbClient(env);
  const job = await db.createPipelineJob({
    job_type: requireString(body.job_type, 'job_type'),
    status: requireString(body.status, 'status'),
    payload: body.payload ? JSON.stringify(body.payload) : null,
    result: body.result ? JSON.stringify(body.result) : null,
    error_message: optionalString(body.error_message) ?? null,
  });

  return success(job, 201);
}

// ─── Community Identity (Phase 13A) ─────────────────────

async function handleGetCommunityProfile(_request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const db = createDbClient(env);
  const userId = requireAuthenticatedUser(auth);

  let profile = await db.getUserProfile(userId);

  if (!profile) {
    // Ensure the durable anonymous user exists first
    await db.getOrCreateUser(userId);

    // Lazy creation
    const publicId = crypto.randomUUID().replace(/-/g, '').substring(0, 21); // basic non-enumerable id
    const shortHash = publicId.substring(0, 4).toUpperCase();
    const displayName = `Reader_${shortHash}`;

    try {
      profile = await db.createUserProfile({
        user_id: userId,
        public_id: publicId,
        display_name: displayName,
        status: 'active'
      });
    } catch (err: any) {
      if (err.message?.includes('UNIQUE') || err.message?.includes('constraint failed') || err.message?.includes('SQLITE_CONSTRAINT')) {
        const existing = await db.getUserProfile(userId);
        if (existing) {
          profile = existing;
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
  }

  // Never expose user_id
  return success({
    public_id: profile.public_id,
    display_name: profile.display_name,
    status: profile.status,
    created_at: profile.created_at
  });
}

async function handlePatchCommunityProfile(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const db = createDbClient(env);
  const userId = requireAuthenticatedUser(auth);
  const body = await parseBody<{ display_name?: string }>(request, true, env);

  let displayName = optionalString(body.display_name);
  if (!displayName) {
    throw new BadRequestError('Display name is required');
  }

  displayName = displayName.trim();

  if (displayName.length < 3 || displayName.length > 30) {
    throw new BadRequestError('Display name must be between 3 and 30 characters');
  }

  const nameRegex = /^[\p{L}\p{M}\p{N} \-_]+$/u;
  if (!nameRegex.test(displayName)) {
    throw new BadRequestError('Display name contains invalid characters');
  }

  const updated = await db.updateUserProfile(userId, displayName);
  if (!updated) {
     throw new NotFoundError('Profile not found');
  }

  return success({
    public_id: updated.public_id,
    display_name: updated.display_name,
    status: updated.status,
    created_at: updated.created_at
  });
}

// ─── Router ───────────────────────────────────────────────

export async function route(request: Request, env: Env): Promise<Response> {
  return withSecurityHeaders(await routeRequest(request, env));
}

async function routeRequest(request: Request, env: Env): Promise<Response> {
  const preflight = handleCorsPreflight(request, env);
  if (preflight) return preflight;

  const url = new URL(request.url);
  const path = url.pathname;

  try {
    let response: Response;

    // Health (no auth)
    if (path === '/api/v1/health' && request.method === 'GET') {
      // In-memory limiter: no D1/KV, so the health check still answers when D1 is down.
      // An exceeded limit still returns 429.
      const rateHeaders = rateLimitHeaders(applyPublicReadRateLimit(request, '/api/v1/health', env));
      response = await handleHealth(request, env, rateHeaders);
      return applyCors(request, response, env);
    }

    const articleMatch = path.match(/^\/api\/v1\/articles\/(\d+)$/);
    if (articleMatch && request.method === 'GET') {
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/articles/:id', env);
      response = await handleGetArticleDetail(request, env, parseInt(articleMatch[1], 10));
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }


    if (path === '/api/v1/events' && request.method === 'GET') {
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/events', env);
      response = await handleGetEvents(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    const eventMatch = path.match(/^\/api\/v1\/events\/([a-zA-Z0-9_-]+)$/);
    if (eventMatch && request.method === 'GET') {
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/events/:hash', env);
      response = await handleGetEvent(request, env, eventMatch[1]);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    const relatedMatch = path.match(/^\/api\/v1\/events\/([a-zA-Z0-9_-]+)\/related$/);
    if (relatedMatch && request.method === 'GET') {
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/events/:hash/related', env);
      const related = await findRelatedEvents(env, relatedMatch[1]);
      if (!related) throw new NotFoundError('Event not found');
      response = success({ related }, 200, { 'Cache-Control': 'public, max-age=600' });
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    const explainMatch = path.match(/^\/api\/v1\/events\/([a-zA-Z0-9_-]+)\/explain$/);
    if (explainMatch && request.method === 'POST') {
      await authenticate(request, env, false);
      // In-memory limiter for cached answers; explainEvent applies D1 limits before any Gemini call.
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/events/:hash/explain', env);
      const explanation = await explainEvent(request, env, explainMatch[1]);
      response = success(explanation, 200, { 'Cache-Control': 'no-store' });
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    // Public API
    if (path === '/api/v1/feed/for-you' && request.method === 'GET') {
      const auth = await authenticate(request, env, false);
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/feed/for-you', env);
      response = await handlePersonalizedFeed(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/feed/since-last-seen' && request.method === 'GET') {
      const auth = await authenticate(request, env, false);
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/feed/since-last-seen', env);
      response = await handleSinceLastSeenFeed(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/feed/ack-seen' && request.method === 'POST') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/feed/ack-seen', env);
      response = await handleAckSeen(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/feed/read-event' && request.method === 'POST') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/feed/read-event', env);
      response = await handleReadEvent(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/feed' && request.method === 'GET') {
      await authenticate(request, env, false);
      const rateInfo = url.searchParams.get('q')
        ? applyPublicReadRateLimit(request, '/api/v1/feed:q', env, FEED_TEXT_MAX_PER_WINDOW)
        : applyPublicReadRateLimit(request, '/api/v1/feed', env);
      response = await handleFeed(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/search' && request.method === 'GET') {
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/search', env, SEARCH_MAX_PER_WINDOW);
      const query = (url.searchParams.get('q') ?? '').trim().slice(0, SEARCH_MAX_QUERY);
      if (query.length < SEARCH_MIN_QUERY) {
        throw new BadRequestError(`q must be at least ${SEARCH_MIN_QUERY} characters`);
      }
      response = success(await searchEvents(env, query), 200, { 'Cache-Control': 'public, max-age=300' });
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/topics' && request.method === 'GET') {
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/topics', env);
      response = await handleGetTopics(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/sources' && request.method === 'GET') {
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/sources', env);
      response = await handleGetSources(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/preferences' && request.method === 'GET') {
      const auth = await authenticate(request, env, false);
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/preferences', env);
      response = await handleGetPreferences(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/preferences' && request.method === 'POST') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/preferences', env);
      response = await handlePostPreferences(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/saved' && request.method === 'GET') {
      const auth = await authenticate(request, env, false);
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/saved', env);
      response = await handleGetSaved(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/saved' && request.method === 'POST') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/saved', env);
      response = await handlePostSaved(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    const savedMatch = path.match(/^\/api\/v1\/saved\/(\d+)$/);
    if (savedMatch && request.method === 'DELETE') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/saved/:id', env);
      response = await handleDeleteSaved(request, env, auth, parseInt(savedMatch[1], 10));
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/suggestions' && request.method === 'POST') {
      await authenticate(request, env, false);
      const rateInfo = await applyClientRateLimit(
        request, '/api/v1/suggestions', SUGGESTION_RATE_WINDOW_SECONDS, SUGGESTION_RATE_MAX, env
      );
      response = await handleCreateSuggestion(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/hide' && request.method === 'POST') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/hide', env);
      response = await handleHide(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/follows' && request.method === 'GET') {
      const auth = await authenticate(request, env, false);
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/follows', env);
      response = await handleGetFollows(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/follows' && request.method === 'POST') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/follows', env);
      response = await handlePostFollow(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/follows' && request.method === 'DELETE') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/follows', env);
      response = await handleDeleteFollow(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/community/profile' && request.method === 'GET') {
      const auth = await authenticate(request, env, false);
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/community/profile', env);
      response = await handleGetCommunityProfile(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/community/profile' && request.method === 'PATCH') {
      const auth = await authenticate(request, env, false);
      const rateInfo = await applyPublicRateLimit(request, '/api/v1/community/profile', env);
      response = await handlePatchCommunityProfile(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    // Internal API

    
    const internalIntelMatch = path.match(/^\/internal\/v1\/events\/([a-zA-Z0-9_-]+)\/community\/intelligence\/generate$/);
    if (internalIntelMatch && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/events/:hash/community/intelligence/generate', env);
      const comm = await import('./community');
      const res = await comm.handleGenerateCommunityIntelligence(request, env, auth, internalIntelMatch[1]);
      return applyCors(request, res, env, rateLimitHeaders(rateInfo));
    }

    const internalCandidatesMatch = path.match(/^\/internal\/v1\/events\/([a-zA-Z0-9_-]+)\/community\/signals\/candidates$/);
    if (internalCandidatesMatch && request.method === 'GET') {
      const auth = await authenticateInternal(request, env);
      requireScopes(auth, ['internal', 'admin']);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/events/:hash/community/signals/candidates', env);
      const comm = await import('./community');
      const res = await comm.handleListCandidateSignals(request, env, internalCandidatesMatch[1]);
      return applyCors(request, res, env, rateLimitHeaders(rateInfo));
    }

    const internalReviewMatch = path.match(/^\/internal\/v1\/events\/([a-zA-Z0-9_-]+)\/community\/signals\/([a-zA-Z0-9_-]+)\/review$/);
    if (internalReviewMatch && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      requireScopes(auth, ['internal', 'admin']);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/events/:hash/community/signals/:id/review', env);
      const comm = await import('./community');
      const res = await comm.handleReviewSignal(request, env, auth, internalReviewMatch[1], internalReviewMatch[2]);
      return applyCors(request, res, env, rateLimitHeaders(rateInfo));
    }

    const internalCommMatch = path.match(/^\/internal\/v1\/community\/posts\/([a-zA-Z0-9_-]+)\/moderate$/);
    if (internalCommMatch && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      const hasPrivilege = auth.scopes.some(s => ['internal', 'admin', 'moderator'].includes(s));
      if (!hasPrivilege) throw new ForbiddenError('Required scopes: internal, admin, or moderator');
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/community/posts/:postId/moderate', env);
      const comm = await import('./community');
      response = await comm.handleModerateCommunityPost(request, env, auth, internalCommMatch[1]);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/internal/v1/articles' && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      requireScopes(auth, ['internal', 'admin']);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/articles', env);
      response = await handleInternalArticles(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/internal/v1/events' && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      requireScopes(auth, ['internal', 'admin']);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/events', env);
      response = await handleInternalEvents(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/internal/v1/ai-jobs' && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      requireScopes(auth, ['internal', 'admin']);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/ai-jobs', env);
      response = await handleInternalAiJobs(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/internal/v1/pipeline-log' && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      requireScopes(auth, ['internal', 'admin']);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/pipeline-log', env);
      response = await handleInternalPipelineLog(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    const internalBriefMatch = path.match(/^\/internal\/v1\/events\/([a-zA-Z0-9_-]+)\/brief$/);
    if (internalBriefMatch && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      requireScopes(auth, ['internal', 'admin']);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/internal/v1/events/:hash/brief', env);
      response = await handleGenerateEventBrief(request, env, internalBriefMatch[1]);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    // --- Phase 13B Community Discussion ---
    if (path.startsWith('/api/v1/events/') || path.startsWith('/api/v1/community/')) {
      const comm = await import('./community');
      
      
      const evtIntelMatch = path.match(/^\/api\/v1\/events\/([a-zA-Z0-9_-]+)\/community\/intelligence$/);
      if (evtIntelMatch) {
        if (request.method === 'GET') {
          const rateInfo = applyPublicReadRateLimit(request, '/api/v1/events/:hash/community/intelligence', env);
          const res = await comm.handleGetCommunityIntelligence(request, env, evtIntelMatch[1]);
          return applyCors(request, res, env, rateLimitHeaders(rateInfo));
        }
      }

      const evtCommMatch = path.match(/^\/api\/v1\/events\/([a-zA-Z0-9_-]+)\/community$/);
      if (evtCommMatch) {
        if (request.method === 'GET') {
          const rateInfo = applyPublicReadRateLimit(request, '/api/v1/events/:hash/community', env);
          response = await comm.handleGetCommunityPosts(request, env, evtCommMatch[1]);
          return applyCors(request, response, env, rateLimitHeaders(rateInfo));
        }
        if (request.method === 'POST') {
          const auth = await authenticate(request, env, false);
          requireAuthenticatedUser(auth);
          const rateInfo = await comm.applyCommunityWriteLimit(request, env, 'post');
          response = await comm.handleCreateCommunityPost(request, env, auth, evtCommMatch[1]);
          return applyCors(request, response, env, rateLimitHeaders(rateInfo));
        }
      }
      
      const postRepliesMatch = path.match(/^\/api\/v1\/community\/posts\/([a-zA-Z0-9_-]+)\/replies$/);
      if (postRepliesMatch) {
        if (request.method === 'GET') {
          const rateInfo = applyPublicReadRateLimit(request, '/api/v1/community/posts/:postId/replies', env);
          response = await comm.handleGetCommunityReplies(request, env, postRepliesMatch[1]);
          return applyCors(request, response, env, rateLimitHeaders(rateInfo));
        }
        if (request.method === 'POST') {
          const auth = await authenticate(request, env, false);
          requireAuthenticatedUser(auth);
          const rateInfo = await comm.applyCommunityWriteLimit(request, env, 'reply');
          response = await comm.handleCreateCommunityReply(request, env, auth, postRepliesMatch[1]);
          return applyCors(request, response, env, rateLimitHeaders(rateInfo));
        }
      }
      
      const postMatch = path.match(/^\/api\/v1\/community\/posts\/([a-zA-Z0-9_-]+)$/);
      if (postMatch) {
        if (request.method === 'PATCH') {
          const auth = await authenticate(request, env, false);
          requireAuthenticatedUser(auth);
          const rateInfo = await applyPublicRateLimit(request, '/api/v1/community/posts/:postId', env);
          response = await comm.handleEditCommunityPost(request, env, auth, postMatch[1]);
          return applyCors(request, response, env, rateLimitHeaders(rateInfo));
        }
        if (request.method === 'DELETE') {
          const auth = await authenticate(request, env, false);
          requireAuthenticatedUser(auth);
          const rateInfo = await applyPublicRateLimit(request, '/api/v1/community/posts/:postId', env);
          response = await comm.handleDeleteCommunityPost(request, env, auth, postMatch[1]);
          return applyCors(request, response, env, rateLimitHeaders(rateInfo));
        }
      }
      
      const postVoteMatch = path.match(/^\/api\/v1\/community\/posts\/([a-zA-Z0-9_-]+)\/vote$/);
      if (postVoteMatch) {
        if (request.method === 'PUT') {
          const auth = await authenticate(request, env, false);
          requireAuthenticatedUser(auth);
          const rateInfo = await comm.applyCommunityWriteLimit(request, env, 'vote');
          response = await comm.handleVoteCommunityPost(request, env, auth, postVoteMatch[1], false);
          return applyCors(request, response, env, rateLimitHeaders(rateInfo));
        }
        if (request.method === 'DELETE') {
          const auth = await authenticate(request, env, false);
          requireAuthenticatedUser(auth);
          const rateInfo = await comm.applyCommunityWriteLimit(request, env, 'vote');
          response = await comm.handleVoteCommunityPost(request, env, auth, postVoteMatch[1], true);
          return applyCors(request, response, env, rateLimitHeaders(rateInfo));
        }
      }
      
      const postReportMatch = path.match(/^\/api\/v1\/community\/posts\/([a-zA-Z0-9_-]+)\/report$/);
      if (postReportMatch && request.method === 'POST') {
        const auth = await authenticate(request, env, false);
        requireAuthenticatedUser(auth);
        const rateInfo = await comm.applyCommunityWriteLimit(request, env, 'report');
        response = await comm.handleReportCommunityPost(request, env, auth, postReportMatch[1]);
        return applyCors(request, response, env, rateLimitHeaders(rateInfo));
      }
      
      if (path === '/api/v1/community/me/interactions' && request.method === 'GET') {
        const auth = await authenticate(request, env, false);
        requireAuthenticatedUser(auth);
        const rateInfo = applyPublicReadRateLimit(request, '/api/v1/community/me/interactions', env);
        response = await comm.handleGetMyInteractions(request, env, auth);
        return applyCors(request, response, env, rateLimitHeaders(rateInfo));
      }
    }

    // --- Reactions on stories and community posts ---
    if (path === '/api/v1/reactions' && (request.method === 'PUT' || request.method === 'DELETE')) {
      const auth = await authenticate(request, env, false);
      requireAuthenticatedUser(auth);
      const comm = await import('./community');
      const reactions = await import('./community-reactions');
      // Own D1-backed per-client limit (60 writes an hour, PUT and DELETE together).
      const rateInfo = await comm.applyCommunityWriteLimit(request, env, 'reaction');
      response = request.method === 'PUT'
        ? await reactions.handleSetReaction(request, env, auth)
        : await reactions.handleRemoveReaction(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/reactions/mine' && request.method === 'GET') {
      const auth = await authenticate(request, env, false);
      requireAuthenticatedUser(auth);
      // In-memory limiter (like /api/v1/feed): the read is at most 50 primary-key lookups.
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/reactions/mine', env);
      const reactions = await import('./community-reactions');
      response = await reactions.handleGetMyReactions(request, env, auth);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    if (path === '/api/v1/reactions/counts' && request.method === 'GET') {
      // No auth, no D1: in-memory limiter, counts from KV only.
      const rateInfo = applyPublicReadRateLimit(request, '/api/v1/reactions/counts', env);
      const reactions = await import('./community-reactions');
      response = await reactions.handleGetReactionCounts(request, env);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    const apiBriefMatch = path.match(/^\/api\/v1\/events\/([a-zA-Z0-9_-]+)\/brief$/);
    if (apiBriefMatch && request.method === 'POST') {
      const auth = await authenticateInternal(request, env);
      requireScopes(auth, ['internal', 'admin']);
      const rateInfo = await applyInternalRateLimit(auth.identifier, '/api/v1/events/:hash/brief', env);
      response = await handleGenerateEventBrief(request, env, apiBriefMatch[1]);
      return applyCors(request, response, env, rateLimitHeaders(rateInfo));
    }

    throw new NotFoundError('Endpoint not found');
  } catch (err) {
    console.error('Unhandled API Error:', err);
    const status = err instanceof Error && 'status' in err ? (err as { status: number }).status : 500;
    const message = (err instanceof Error && status !== 500) ? err.message : 'Internal Server Error';
    const response = error(
      message,
      status,
      err instanceof WriteRateLimitError ? { 'Retry-After': String(err.retryAfter) } : undefined
    );
    return applyCors(request, response, env);
  }
}
