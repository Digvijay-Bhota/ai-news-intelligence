/**
 * Shared types for AI News Intelligence Workers — Phase 0 (Canonical)
 */

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  HMAC_SECRET: string;
  GEMINI_API_KEY: string;
  /**
   * Optional JSON per-task model route override; only allowlisted models are used.
   *
   * IMPORTANT: if an override routes a task through "gemini-3.6-flash" directly
   * (e.g. {"event_brief":["gemini-3.6-flash"]}), that is direct operator-selected
   * routing. gemini-3.6-flash is then called under the model router's ordinary
   * attempt/cooldown rules like any other model — it is NOT limited by
   * GEMINI_ESCALATION_DAILY_LIMIT or ESCALATION_HARD_MAX_PER_DAY. Those only
   * bound the separate, automatic quality-escalation path (see
   * GEMINI_ESCALATION_ENABLED and gemini-escalation.ts), which only ever fires
   * when a task's route does NOT already contain gemini-3.6-flash. Routing a
   * task through gemini-3.6-flash here means every eligible run of that task
   * can call the paid model, with no daily call cap of its own.
   */
  GEMINI_MODEL_ROUTES?: string;
  /**
   * Opt-in switch for the automatic Gemini 3.6 Flash quality-escalation path;
   * must be exactly "true" to enable. Disabled by default. This path is
   * distinct from routing gemini-3.6-flash directly via GEMINI_MODEL_ROUTES
   * (see that field's comment) — it only ever triggers as a bounded fallback
   * after every free-tier Lite model in a task's route has already failed
   * with a genuine output-validation error, and only for event_brief,
   * narrative_delta, and claim_comparison.
   */
  GEMINI_ESCALATION_ENABLED?: string;
  /**
   * Daily budget for the automatic quality-escalation path ONLY, parsed and
   * clamped to [0, ESCALATION_HARD_MAX_PER_DAY] — see gemini-escalation.ts.
   * Unset/non-numeric/negative/fractional values are treated as 0 (disabled).
   *
   * This is NOT a global cap on all gemini-3.6-flash usage: a task routed
   * through gemini-3.6-flash directly via GEMINI_MODEL_ROUTES bypasses this
   * limit entirely and is uncapped per day (see that field's comment).
   */
  GEMINI_ESCALATION_DAILY_LIMIT?: string;
  /**
   * Enables Gemini attempt telemetry (the gemini_attempts table, see
   * gemini-telemetry.ts). Off by default: only exactly "true" turns it on;
   * unset, empty, "false" or any other value means no capture and no writes.
   */
  GEMINI_TELEMETRY_ENABLED?: string;
  /** Workers AI, used to embed articles (tasks/semantic-index.ts). */
  AI?: Ai;
  /** Vectorize index of article embeddings: 384 dimensions, cosine. */
  ARTICLE_INDEX?: Vectorize;
  /** Only exactly "true" lets the hourly run update the semantic index. */
  SEMANTIC_INDEX_ENABLED?: string;
  PIPELINE_TOKEN_ID: string;
  ENVIRONMENT: string;
  CORS_ORIGIN: string;
  PUBLIC_RATE_LIMIT_WINDOW_SECONDS: string;
  PUBLIC_RATE_LIMIT_MAX_REQUESTS: string;
  INTERNAL_RATE_LIMIT_WINDOW_SECONDS: string;
  INTERNAL_RATE_LIMIT_MAX_REQUESTS: string;
  PUBLIC_BODY_LIMIT_BYTES: string;
  INTERNAL_BODY_LIMIT_BYTES: string;
  HMAC_ALGORITHM: string;
  HMAC_HEADER: string;
  NONCE_HEADER: string;
  TIMESTAMP_HEADER: string;
  REPLAY_WINDOW_SECONDS: string;
  VERSION?: string;
  /** Workers version metadata (`[version_metadata]` in wrangler.toml); absent in tests. */
  CF_VERSION_METADATA?: { id?: string; tag?: string; timestamp?: string };
}

// ─── Entities ──────────────────────────────────────────────

export interface Source {
  id: number;
  name: string;
  feed_url: string | null;
  base_url: string;
  source_type: string;
  reliability_score: number;
  fetch_interval_minutes: number;
  active: number;
  last_fetched_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface ArticleRaw {
  id: number;
  external_id: string;
  source_id: number;
  title: string;
  summary: string | null;
  url: string;
  raw_content: string | null;
  published_at: number | null;
  fetched_at: number;
  language: string;
  status: string;
  created_at: number;
  /** Validated image URL from RSS ingestion (migration 0014); null or absent when none. */
  image_url?: string | null;
  /** Image credit tied to image_url by the feed structure; null or absent when none. */
  image_credit?: string | null;
}

export interface ArticleContent {
  id: number;
  article_raw_id: number;
  cleaned_text: string | null;
  extracted_entities: string | null;
  readability_score: number | null;
  word_count: number | null;
  processed_at: number;
}

export interface Event {
  id: number;
  event_hash: string;
  title: string;
  description: string | null;
  severity: string;
  started_at: number | null;
  ended_at: number | null;
  status: string;
  created_at: number;
}

export interface ArticleEvent {
  article_raw_id: number;
  event_id: number;
  relevance_score: number;
}

export interface Topic {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  parent_id: number | null;
  active: number;
  created_at: number;
}

export interface ArticleTopic {
  article_raw_id: number;
  topic_id: number;
  confidence: number;
}

export interface PipelineJob {
  id: number;
  job_type: string;
  status: string;
  payload: string | null;
  result: string | null;
  error_message: string | null;
  started_at: number | null;
  completed_at: number | null;
  retry_count: number;
  created_at: number;
}

export interface AiJob {
  id: number;
  article_raw_id: number | null;
  job_type: string;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  status: string;
  result: string | null;
  error_message: string | null;
  started_at: number | null;
  completed_at: number | null;
  created_at: number;
}

export interface AiLog {
  id: number;
  ai_job_id: number | null;
  log_level: string;
  message: string;
  metadata: string | null;
  created_at: number;
}

export interface DedupHash {
  id: number;
  hash: string;
  article_raw_id: number | null;
  hash_type: string;
  created_at: number;
}

export interface SourceHealth {
  id: number;
  source_id: number;
  status: string;
  last_success_at: number | null;
  last_failure_at: number | null;
  consecutive_failures: number;
  error_message: string | null;
  response_time_ms: number | null;
  checked_at: number;
}

export interface AnalyticsDaily {
  id: number;
  date: string;
  articles_fetched: number;
  articles_processed: number;
  articles_published: number;
  api_requests: number;
  errors: number;
  avg_response_time_ms: number | null;
  created_at: number;
}

export interface User {
  id: string;
  created_at: number;
  last_active_at: number;
  acknowledged_through: number;
}

export interface UserProfile {
  user_id: string;
  public_id: string;
  display_name: string;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface UserEventRead {
  user_id: string;
  event_id: number;
  read_at: number;
  seen_article_count: number;
  seen_brief_version: number;
  seen_narrative_version: number;
  seen_claim_version: number;
}

export type SinceLastSeenChangeType =
  | 'NEW_EVENT'
  | 'NARRATIVE_EVOLVED'
  | 'CROSS_SOURCE_PERSPECTIVE'
  | 'NEW_REPORTING'
  | null;

export interface SinceLastSeenInfo {
  change_type: SinceLastSeenChangeType;
  is_new: boolean;
  has_updates: boolean;
  new_article_count: number;
  change_summary: string | null;
  last_changed_at: number | null;
}

export type FollowTargetType = 'topic' | 'event' | 'source';

export interface UserFollow {
  id: number;
  user_id: string;
  target_type: FollowTargetType;
  target_id: string;
  created_at: number;
}

export interface PersonalizedFeedItem {
  id: number;
  hash: string;
  title: string;
  description: string | null;
  severity: string;
  freshness: string;
  /** Derived from the event's title (utils/categories.ts, matching /api/v1/events), or null. */
  category?: string | null;
  /** Lead image of the event (same selection rule as /api/v1/events), or null when none. */
  image_url?: string | null;
  image_credit?: string | null;
  image_link?: string | null;
  article_count: number;
  source_count: number;
  started_at: number | null;
  last_published_at: number | null;
  topics: string[];
  sources: string[];
  brief_version: number;
  has_narrative_delta: boolean;
  has_claim_comparison: boolean;
  score: number;
  rank_reasons: string[];
  since_last_seen?: SinceLastSeenInfo;
}

export interface PersonalizedFeedResult {
  items: PersonalizedFeedItem[];
  meta: {
    total: number;
    limit: number;
    offset: number;
    user_has_follows: boolean;
    fallback_applied: boolean;
    acknowledged_through?: number;
    unread_event_count?: number;
    updated_event_count?: number;
    all_caught_up?: boolean;
  };
}

export interface SinceLastSeenFeedResult {
  items: PersonalizedFeedItem[];
  meta: {
    total_changed_events: number;
    acknowledged_through: number;
    all_caught_up: boolean;
    limit: number;
    offset: number;
  };
}

export interface UserPreference {
  id: number;
  user_id: string;
  preferred_topics: string | null;
  preferred_sources: string | null;
  digest_frequency: string;
  email: string | null;
  created_at: number;
  updated_at: number;
}

export interface SavedArticle {
  id: number;
  user_id: string;
  article_raw_id: number;
  note: string | null;
  created_at: number;
}

export interface HiddenStory {
  id: number;
  user_id: string;
  article_raw_id: number;
  reason: string;
  created_at: number;
}

export interface NewsletterQueue {
  id: number;
  user_id: string;
  article_raw_id: number;
  sent: number;
  sent_at: number | null;
  created_at: number;
}

export interface PipelineToken {
  id: number;
  token_id: string;
  token_secret_hash: string;
  name: string;
  scopes: string;
  active: number;
  created_at: number;
  expires_at: number | null;
}

// ─── API Types ─────────────────────────────────────────────

export interface ArticleExtractedEntities {
  topics?: string[];
  events?: {
    title: string;
    description: string;
    severity: string;
  }[];
}

export interface FeedItem {
  id: number;
  external_id: string;
  title: string;
  summary: string | null;
  url: string;
  source: string;
  published_at: number | null;
  /** Derived from the article's topics (utils/categories.ts). */
  category: string | null;
  topics: string[];
  events: { title: string; hash: string }[];
  extracted_entities?: ArticleExtractedEntities;
  /** Re-validated against the source's exact image hosts on every response. */
  image_url: string | null;
  image_credit: string | null;
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  meta?: {
    page?: number;
    limit?: number;
    total?: number;
  };
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface EventSummary {
  hash: string;
  title: string;
  description: string | null;
  severity: string;
  started_at: number | null;
  article_count: number;
  last_published_at: number | null;
  freshness: "developing" | "active" | "stale";
  source_count?: number;
  first_published_at?: number | null;
}

/** Deterministic intelligence derived from existing event coverage data. No AI, no new DB queries. */
export interface EventIntelligence {
  /** Number of unique topics seen across all articles in this event. */
  topic_count: number;
  /** Deduplicated, sorted topic strings from extracted_entities.topics. */
  unique_topics: string[];
  /** Days between first and last published article. Null if timestamps unavailable. */
  days_active: number | null;
  /** Articles per day (total_articles / max(days_active, 1)), 1dp. Null if timestamps unavailable. */
  coverage_density: number | null;
  /** Name of the source with the highest article count for this event. */
  top_source: string | null;
}

/** Event object as returned by GET /api/v1/events/:hash — includes freshness and last_published_at. */
export interface EventDetailEvent {
  hash: string;
  title: string;
  description: string | null;
  severity: string;
  started_at: number | null;
  last_published_at: number | null;
  freshness: "developing" | "active" | "stale";
}

export interface GlobalFreshnessSummary {
  total: number;
  developing: number;
  active: number;
  stale: number;
}

export interface EventListResponse {
  items: EventSummary[];
  summary: GlobalFreshnessSummary;
}

// ─── Phase 9: Grounded AI Event Briefing & Change Detection ───

export interface EventBriefSourceReference {
  article_id: number;
  claim_context: string;
}

export interface EventBriefKeyEntity {
  name: string;
  type: string;
  relevance: string;
}

export interface EventBrief {
  summary: string;
  why_it_matters: string;
  key_developments: string[];
  key_entities: EventBriefKeyEntity[];
  uncertainties: string[];
  source_references: EventBriefSourceReference[];
}

export type EventBriefAttemptStatus = 'completed' | 'generating' | 'deferred' | 'failed';

export type EventBriefFailureClass =
  | 'quota_exhausted'
  | 'rate_limited'
  | 'model_unavailable'
  | 'validation_error'
  | 'upstream_error'
  | 'generation_failed';

export interface EventBriefAttempt {
  version: number;
  status: EventBriefAttemptStatus;
  attempted_at: number;
  article_fingerprint: string | null;
  article_count: number;
  source_count: number;
  error_class: EventBriefFailureClass | null;
}

export interface EventBriefRow {
  id: number;
  event_id: number;
  content: string;
  article_fingerprint: string;
  article_ids: string;
  source_count: number;
  article_count: number;
  model: string;
  version: number;
  status: EventBriefAttemptStatus;
  error_message: string | null;
  created_at: number;
  updated_at: number;
}

export interface EventBriefMetadata {
  version: number;
  status: EventBriefAttemptStatus | 'unavailable';
  generated_at: number | null;
  model: string | null;
  article_fingerprint: string | null;
  article_count: number;
  source_count: number;
  is_stale: boolean;
  unincorporated_article_count: number;
}

export interface ChangeSummary {
  has_changed: boolean;
  article_delta: number;
  source_delta: number;
  latest_activity_at: number | null;
}

// ─── Phase 10: Narrative Evolution & Cross-Source Intelligence ─

export interface NewlyConfirmedFact {
  statement: string;
  source_references: number[];
}

export interface ChangedClaim {
  previous_statement: string;
  current_statement: string;
  change_type: 'refined' | 'expanded' | 'contradicted' | 'retracted' | 'uncertain';
  source_references: number[];
}

export interface RemovedClaim {
  statement: string;
  source_references: number[];
}

export interface NarrativeDelta {
  previous_version: number;
  current_version: number;
  summary: string;
  newly_confirmed: NewlyConfirmedFact[];
  changed_claims: ChangedClaim[];
  removed_or_no_longer_supported: RemovedClaim[];
  unchanged_core: string[];
  open_questions: string[];
}

export interface EventNarrativeDeltaRow {
  id: number;
  event_id: number;
  previous_version: number;
  current_version: number;
  content: string; // JSON string of NarrativeDelta
  article_fingerprint: string;
  model: string;
  status: 'completed' | 'generating' | 'deferred' | 'failed';
  error_message: string | null;
  created_at: number;
  updated_at: number;
}

export interface NarrativeDeltaMetadata {
  previous_version: number;
  current_version: number;
  status: 'completed' | 'generating' | 'deferred' | 'failed' | 'unavailable';
  model: string | null;
  generated_at: number | null;
  article_fingerprint: string | null;
}

export interface ClaimSourcePosition {
  source_id: number;
  source_name: string;
  position: string;
  article_ids: number[];
}

export interface ClaimComparison {
  claim: string;
  status: 'consensus' | 'disputed' | 'unconfirmed' | 'evolving';
  sources: ClaimSourcePosition[];
}

export interface EventClaimComparisonRow {
  id: number;
  event_id: number;
  version: number;
  content: string; // JSON string of ClaimComparison[]
  article_fingerprint: string;
  model: string;
  status: 'completed' | 'generating' | 'deferred' | 'failed';
  error_message: string | null;
  created_at: number;
  updated_at: number;
}

export interface ClaimComparisonMetadata {
  version: number;
  status: 'completed' | 'generating' | 'deferred' | 'failed' | 'unavailable';
  model: string | null;
  generated_at: number | null;
  claim_count: number;
  article_fingerprint: string | null;
}

// ─── Phase 13: Community Identity & Discussion ──────────────


export interface CommunityPost {
  id: string;
  event_id: number;
  user_id: string;
  parent_id: string | null;
  body: string;
  status: 'active' | 'flagged' | 'hidden' | 'deleted';
  context_anchor_type: string | null;
  context_anchor_id: string | null;
  created_at: number;
  updated_at: number;
  edited_at: number | null;
  edit_count: number;
}

export interface CommunityVote {
  post_id: string;
  user_id: string;
  vote_type: string;
  created_at: number;
}

export interface CommunityReport {
  post_id: string;
  user_id: string;
  reason: string;
  created_at: number;
}

export interface ModerationAudit {
  id: number;
  post_id: string;
  actor: string;
  actor_role: string;
  previous_state: string | null;
  new_state: string;
  reason: string | null;
  created_at: number;
}

export interface PublicCommunityPost extends Omit<CommunityPost, 'user_id' | 'status'> {
  /** null when the author has no community profile. */
  author_public_id: string | null;
  author_display_name: string;
  upvotes: number;
  reply_count: number;
}
