/**
 * Grounded AI Event Briefing & Change Detection Engine
 */

import type { Env, ArticleRaw, EventBrief, EventBriefRow } from '../types';
import { createDbClient } from '../db/client';
import { generateEventBriefFromGemini } from './gemini';
import { GeminiOutputValidationError } from './gemini-errors';
import { attemptsMetadata, classifyTaskFailureOutcome, getModelRoute } from './model-router';
import { runGeminiTaskWithEscalation } from './gemini-escalation';

/**
 * Computes a deterministic SHA-256 fingerprint representing the exact article set and state of an event.
 * Includes article ID, publication timestamp, source ID, normalized title, and a bounded content signal.
 */
export async function computeArticleFingerprint(
  eventId: number | string,
  articles: {
    id: number;
    published_at: number | null;
    source_id: number;
    title: string;
    summary?: string | null;
    raw_content?: string | null;
  }[]
): Promise<string> {
  // 1. Sort articles deterministically by ID
  const sorted = [...articles].sort((a, b) => a.id - b.id);

  // 2. Format canonical string representation with bounded content signal (first 300 chars of summary or content)
  const canonicalArticles = sorted
    .map(a => {
      const contentSnippet = (a.summary || a.raw_content || '').trim().slice(0, 300).toLowerCase();
      return `${a.id}:${a.published_at ?? 0}:${a.source_id}:${a.title.trim().toLowerCase()}:${contentSnippet}`;
    })
    .join('|');

  const payload = `${eventId}|${canonicalArticles}`;

  // 3. Compute SHA-256 hash
  const encoder = new TextEncoder();
  const data = encoder.encode(payload);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Validates the structured output of the Gemini event briefing synthesis.
 * Enforces structural provenance grounding by ensuring every cited article ID
 * exists within the event's actual article set, all claim contexts are non-empty,
 * and duplicate citations are deduplicated.
 *
 * NOTE: This validates structural reference integrity and schema compliance;
 * it does not perform semantic natural language entailment verification.
 */
export function validateEventBrief(
  raw: unknown,
  validArticleIds: Set<number>
): asserts raw is EventBrief {
  if (!raw || typeof raw !== 'object') {
    throw new GeminiOutputValidationError('Invalid brief structure: expected a JSON object');
  }

  const data = raw as Record<string, unknown>;

  // 1. Summary
  if (typeof data.summary !== 'string' || data.summary.trim().length < 20 || data.summary.length > 2500) {
    throw new GeminiOutputValidationError('Invalid brief structure: summary must be a string between 20 and 2500 characters');
  }

  // 2. Why It Matters
  if (typeof data.why_it_matters !== 'string' || data.why_it_matters.trim().length < 10 || data.why_it_matters.length > 1500) {
    throw new GeminiOutputValidationError('Invalid brief structure: why_it_matters must be a string between 10 and 1500 characters');
  }

  // 3. Key Developments
  if (!Array.isArray(data.key_developments) || data.key_developments.length === 0 || data.key_developments.length > 12) {
    throw new GeminiOutputValidationError('Invalid brief structure: key_developments must be an array of 1 to 12 items');
  }
  for (const dev of data.key_developments) {
    if (typeof dev !== 'string' || dev.trim().length === 0 || dev.length > 600) {
      throw new GeminiOutputValidationError('Invalid brief structure: each key development must be a string between 1 and 600 characters');
    }
  }

  // 4. Key Entities
  if (!Array.isArray(data.key_entities) || data.key_entities.length > 20) {
    throw new GeminiOutputValidationError('Invalid brief structure: key_entities must be an array of at most 20 items');
  }
  for (const entity of data.key_entities) {
    if (!entity || typeof entity !== 'object') {
      throw new GeminiOutputValidationError('Invalid brief structure: entity must be an object');
    }
    const e = entity as Record<string, unknown>;
    if (typeof e.name !== 'string' || !e.name.trim() || e.name.length > 100) {
      throw new GeminiOutputValidationError('Invalid brief structure: entity name must be a string between 1 and 100 characters');
    }
    if (typeof e.type !== 'string' || !e.type.trim() || e.type.length > 50) {
      throw new GeminiOutputValidationError('Invalid brief structure: entity type must be a string between 1 and 50 characters');
    }
    if (typeof e.relevance !== 'string' || !e.relevance.trim() || e.relevance.length > 300) {
      throw new GeminiOutputValidationError('Invalid brief structure: entity relevance must be a string between 1 and 300 characters');
    }
  }

  // 5. Uncertainties
  if (!Array.isArray(data.uncertainties) || data.uncertainties.length > 10) {
    throw new GeminiOutputValidationError('Invalid brief structure: uncertainties must be an array of at most 10 items');
  }
  for (const unc of data.uncertainties) {
    if (typeof unc !== 'string' || unc.trim().length === 0 || unc.length > 600) {
      throw new GeminiOutputValidationError('Invalid brief structure: each uncertainty must be a string between 1 and 600 characters');
    }
  }

  // 6. Source References & Grounding Validation
  if (!Array.isArray(data.source_references) || data.source_references.length === 0 || data.source_references.length > 30) {
    throw new GeminiOutputValidationError('Invalid brief structure: source_references must be an array of 1 to 30 items');
  }

  const seenRefs = new Set<string>();
  const deduplicatedRefs = [];

  for (const ref of data.source_references) {
    if (!ref || typeof ref !== 'object') {
      throw new GeminiOutputValidationError('Invalid brief structure: source reference must be an object');
    }
    const r = ref as Record<string, unknown>;
    const articleId = typeof r.article_id === 'number' ? r.article_id : parseInt(String(r.article_id), 10);

    if (isNaN(articleId)) {
      throw new GeminiOutputValidationError('Invalid brief structure: source reference article_id must be a valid number');
    }

    // STRICT PROVENANCE GROUNDING: article_id MUST be one of the event's actual articles!
    if (!validArticleIds.has(articleId)) {
      throw new GeminiOutputValidationError(
        `Grounding violation: source reference article_id ${articleId} is not in the event article set`
      );
    }

    if (typeof r.claim_context !== 'string' || r.claim_context.trim().length === 0 || r.claim_context.length > 500) {
      throw new GeminiOutputValidationError('Invalid brief structure: claim_context must be a string between 1 and 500 characters');
    }

    const key = `${articleId}:${r.claim_context.trim()}`;
    if (!seenRefs.has(key)) {
      seenRefs.add(key);
      deduplicatedRefs.push({
        article_id: articleId,
        claim_context: r.claim_context.trim(),
      });
    }
  }

  // Assign cleaned & verified references
  data.source_references = deduplicatedRefs;
}

/**
 * Parses and validates a persisted EventBrief JSON payload without throwing.
 * Returns null when stored content is invalid JSON or fails EventBrief validation.
 */
export function parseStoredEventBrief(
  content: string,
  validArticleIds: Set<number>
): EventBrief | null {
  try {
    const parsed: unknown = JSON.parse(content);
    validateEventBrief(parsed, validArticleIds);
    return parsed;
  } catch {
    return null;
  }
}

/** Another worker holds the generation lease for this event state; nothing failed. */
export class EventBriefLeaseHeldError extends Error {
  constructor(eventId: number) {
    super(`Generation in progress: another worker holds active lease for event ${eventId}`);
  }
}

/**
 * Generates and durably persists an AI Event Brief with provenance and fingerprint tracking.
 */
export async function generateAndSaveEventBrief(
  env: Env,
  event: { id: number; hash: string; title: string; description: string | null; severity: string },
  articles: (ArticleRaw & { source?: string })[]
): Promise<EventBriefRow> {
  if (articles.length === 0) {
    throw new Error('Cannot generate brief for an event with no articles');
  }

  const db = createDbClient(env);

  // 0. Pre-flight schema validation: do not attempt expensive synthesis if table not migrated
  const hasTable = await db.hasEventBriefsTable();
  if (!hasTable) {
    throw new Error('Database schema for event briefs is not yet migrated');
  }

  // 1. Calculate deterministic article fingerprint
  const fingerprint = await computeArticleFingerprint(event.id, articles);

  // 2. Check if a brief already exists for this exact fingerprint
  const existing = await db.getEventBriefByFingerprint(event.id, fingerprint);
  if (existing && existing.status === 'completed') {
    return existing;
  }

  const validArticleIds = new Set(articles.map(a => a.id));
  const distinctSources = new Set(articles.map(a => a.source_id));
  const plannedModel = getModelRoute(env, 'event_brief')[0];

  // Determine brief version number (reuse version on retry of existing fingerprint)
  const latestBrief = await db.getLatestEventBrief(event.id);
  const nextVersion = existing ? existing.version : (latestBrief ? latestBrief.version + 1 : 1);

  // 3. Atomic generation lease to prevent duplicate external Gemini calls across workers
  const lease = await db.acquireEventBriefLease({
    event_id: event.id,
    article_fingerprint: fingerprint,
    article_ids: JSON.stringify(Array.from(validArticleIds)),
    source_count: distinctSources.size,
    article_count: articles.length,
    model: plannedModel,
    version: nextVersion,
  });

  if (!lease) {
    if (existing && existing.status === 'completed') return existing;
    throw new EventBriefLeaseHeldError(event.id);
  }

  // 3b. Track the AI job only once this worker holds the lease, so a lease
  // conflict never leaves a running job behind.
  let aiJobId: number | null = null;
  try {
    aiJobId = (await db.createAiJob({
      article_raw_id: null,
      job_type: 'event_brief',
      model: plannedModel,
      status: 'running',
    })).id;

    // 4. Synthesize with Gemini; 5. strictly validate output & verify grounding per model attempt
    const { value: rawBrief, model: servedModel } = await runGeminiTaskWithEscalation(env, 'event_brief', async (model) => {
      const raw = await generateEventBriefFromGemini(
        env,
        { title: event.title, description: event.description, severity: event.severity },
        articles.map(a => ({
          id: a.id,
          title: a.title,
          summary: a.summary,
          raw_content: a.raw_content,
          source: a.source || `Source #${a.source_id}`,
          published_at: a.published_at,
        })),
        model
      );
      validateEventBrief(raw, validArticleIds);
      return raw;
    });

    // 6. Durably save brief
    const savedBrief = await db.saveEventBrief({
      event_id: event.id,
      content: JSON.stringify(rawBrief),
      article_fingerprint: fingerprint,
      article_ids: JSON.stringify(Array.from(validArticleIds)),
      source_count: distinctSources.size,
      article_count: articles.length,
      model: servedModel,
      version: nextVersion,
      status: 'completed',
      error_message: null,
    });

    await db.updateAiJobStatus(
      aiJobId, 'completed', JSON.stringify({ brief_id: savedBrief.id, version: nextVersion }),
      undefined, servedModel === plannedModel ? undefined : servedModel
    );
    return savedBrief;
  } catch (error) {
    const { status, logLevel, errorMessage } = classifyTaskFailureOutcome(
      error,
      'Unknown error during event brief generation'
    );
    // Bookkeeping failures must not skip releasing the lease below or mask the original error.
    if (aiJobId !== null) {
      await db.createAiLog(aiJobId, errorMessage, logLevel, attemptsMetadata('event_brief', error)).catch(() => {});
      await db.updateAiJobStatus(aiJobId, status, undefined, errorMessage).catch(() => {});
    }

    // Record failure/deferred status in event_briefs for provenance/observability; this also
    // moves the row out of 'generating', releasing the lease for a retry without hiding prior completed versions.
    await db.saveEventBrief({
      event_id: event.id,
      content: JSON.stringify({ error: errorMessage }),
      article_fingerprint: fingerprint,
      article_ids: JSON.stringify(Array.from(validArticleIds)),
      source_count: distinctSources.size,
      article_count: articles.length,
      model: plannedModel,
      version: nextVersion,
      status,
      error_message: errorMessage,
    }).catch(() => {});

    throw error;
  }
}
