export interface ArticleExtractedEntities {
  topics?: string[];
  events?: {
    title: string;
    description: string;
    severity: string;
  }[];
}

export interface Article {
  id: number;
  external_id: string;
  title: string;
  summary: string | null;
  url: string;
  source: string;
  published_at: number | null;
  category: string | null;
  topics: string[];
  events: { title: string; hash: string }[];
  extracted_entities?: ArticleExtractedEntities;
  /**
   * The publisher's own image, already limited by the API to the source's approved
   * image hosts (null otherwise). Hotlinked only; shown with image_credit.
   */
  image_url?: string | null;
  image_credit?: string | null;
}

/**
 * GET /api/v1/articles/:id data (the Worker's getArticleDetailById). Its
 * image_url/image_credit fields are deliberately not typed here: the article
 * page does not show the image; only story cards do.
 */
export interface ArticleDetail {
  id: number;
  external_id: string;
  title: string;
  summary: string | null;
  cleaned_text: string | null;
  url: string;
  source: string;
  published_at: number | null;
  topics: { name: string; slug: string }[];
  events: { event_hash: string; title: string; description: string | null; severity: string; started_at: number | null }[];
  /**
   * Key Entities labels: the topic strings from the processor's stored
   * extracted_entities (trimmed, unique; [] when none). Rendered as text.
   */
  extracted_entities: string[];
}

export interface Topic {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  active: number;
}

export interface Source {
  id: number;
  name: string;
  base_url: string;
  source_type: string;
  active: number;
  /** Unix seconds of the last successful feed fetch, or null if never. */
  last_fetched_at?: number | null;
}

export interface FeedResponse {
  success: boolean;
  data: {
    meta: {
      limit: number;
      offset: number;
      total: number;
    };
    items: Article[];
  };
}

export interface TopicsResponse {
  success: boolean;
  data: Topic[];
}

export interface SourcesResponse {
  success: boolean;
  data: Source[];
}

export interface EventIntelligence {
  topic_count: number;
  unique_topics: string[];
  days_active: number | null;
  coverage_density: number | null;
  top_source: string | null;
}

export interface EventDetailResponse {
  success: boolean;
  data: {
    event: {
      hash: string;
      title: string;
      description: string | null;
      severity: string;
      started_at: number | null;
      last_published_at: number | null;
      freshness: "developing" | "active" | "stale";
      category?: string | null;
    };
    coverage: {
      total_articles: number;
      total_sources: number;
      first_published_at: number | null;
      last_published_at: number | null;
      sources: {
        name: string;
        article_count: number;
        first_published_at: number | null;
      }[];
    };
    intelligence: EventIntelligence;
    brief: EventBrief | null;
    brief_metadata: EventBriefMetadata | null;
    latest_attempt?: EventBriefAttempt | null;
    narrative_delta?: NarrativeDelta | null;
    narrative_delta_metadata?: NarrativeDeltaMetadata | null;
    claim_comparisons?: ClaimComparison[];
    claim_comparison_metadata?: ClaimComparisonMetadata | null;
    change_summary: ChangeSummary | null;
    articles: Article[];
  };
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

export interface EventSummary {
  hash: string;
  title: string;
  description: string | null;
  severity: string;
  started_at: number | null;
  article_count: number;
  last_published_at: number | null;
  freshness: "developing" | "active" | "stale";
  category?: string | null;
  source_count?: number;
  first_published_at?: number | null;
  /** Lead image of the event (its best article with an image from an approved host); null if none, absent in values cached before it existed. */
  image_url?: string | null;
  image_credit?: string | null;
  /** The original article's URL, for linking the image to its source. */
  image_link?: string | null;
  topics?: string[];
  sources?: string[];
  brief_version?: number;
  has_narrative_delta?: boolean;
  has_claim_comparison?: boolean;
  score?: number;
  rank_reasons?: string[];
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

export interface PersonalizedFeedItem extends EventSummary {
  id?: number;
  score: number;
  rank_reasons: string[];
  brief_version: number;
  has_narrative_delta: boolean;
  has_claim_comparison: boolean;
  since_last_seen?: SinceLastSeenInfo;
}

export interface PersonalizedFeedResponse {
  success: boolean;
  data: {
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
  };
}

export interface SinceLastSeenFeedResponse {
  success: boolean;
  data: {
    items: PersonalizedFeedItem[];
    meta: {
      total_changed_events: number;
      acknowledged_through: number;
      all_caught_up: boolean;
      limit: number;
      offset: number;
    };
  };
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

export interface ClaimComparisonMetadata {
  version: number;
  status: 'completed' | 'generating' | 'deferred' | 'failed' | 'unavailable';
  model: string | null;
  generated_at: number | null;
  claim_count: number;
  article_fingerprint: string | null;
}

// ─── Phase 11A: Identity Foundation & Follow Graph ────────────

export type FollowTargetType = 'topic' | 'event' | 'source';

export interface UserFollow {
  id: string;
  user_id: string;
  target_type: FollowTargetType;
  target_id: string;
  created_at: number;
}

// ─── Phase 13: Community Discussion ──────────────

/**
 * A post or reply from the public community API (the Worker's
 * PublicCommunityPost); only the fields the UI reads.
 */
export interface PublicCommunityPost {
  id: string;
  body: string;
  author_display_name: string;
  created_at: number;
  upvotes: number;
  reply_count: number;
}

