/**
 * Related stories: other events whose articles are closest in meaning to this
 * event's articles, using the vectors kept by the semantic index.
 *
 * Returns nothing when the index is off, has none of this event's articles, or
 * Vectorize fails: the event page works without it.
 */

import type { Env } from '../types';
import { semanticIndexEnabled } from '../tasks/semantic-index';
import { getCache, setCacheBestEffort } from './cache';

/** Cosine score below which a match is not shown. Tune against real results. */
export const RELATED_MIN_SCORE = 0.75;
export const RELATED_LIMIT = 4;
/** One Vectorize query per seed article. */
const SEED_ARTICLES = 3;
/** The free plan's Vectorize queries are counted by the month, so an answer is kept for a day. */
export const RELATED_CACHE_TTL_SECONDS = 24 * 3600;
const MATCHES_PER_SEED = 20;

export interface RelatedEvent {
  event_hash: string;
  title: string;
  started_at: number | null;
}

interface MatchRow extends RelatedEvent {
  article_id: number;
}

export async function findRelatedEvents(env: Env, eventHash: string): Promise<RelatedEvent[] | null> {
  const db = env.DB;
  const event = await db
    .prepare("SELECT id FROM events WHERE event_hash = ?1 AND status != 'false_positive'")
    .bind(eventHash)
    .first<{ id: number }>();
  if (!event) return null;

  const index = env.ARTICLE_INDEX;
  if (!semanticIndexEnabled(env) || !index) return [];

  const cacheKey = `related:v1:${event.id}`;
  const cached = await getCache<RelatedEvent[]>(cacheKey, env);
  if (cached) return cached;

  const seeds = await db
    .prepare(
      `SELECT ae.article_raw_id AS id FROM article_events ae
       JOIN article_embeddings e ON e.article_raw_id = ae.article_raw_id
       WHERE ae.event_id = ?1
       ORDER BY e.published_at DESC
       LIMIT ?2`
    )
    .bind(event.id, SEED_ARTICLES)
    .all<{ id: number }>();

  const scores = new Map<number, number>();
  try {
    const results = await Promise.all(
      (seeds.results ?? []).map((seed) => index.queryById(String(seed.id), { topK: MATCHES_PER_SEED }))
    );
    for (const result of results) {
      for (const match of result.matches) {
        const id = Number(match.id);
        if (match.score >= RELATED_MIN_SCORE && match.score > (scores.get(id) ?? 0)) scores.set(id, match.score);
      }
    }
  } catch (err) {
    console.error('Related stories lookup failed:', err instanceof Error ? err.message : 'unknown error');
    return [];
  }
  // An event whose articles are not indexed yet is asked again next time.
  if ((seeds.results ?? []).length === 0) return [];
  if (scores.size === 0) return keep([]);

  const rows = await db
    .prepare(
      `SELECT ae.article_raw_id AS article_id, ev.event_hash, ev.title, ev.started_at
       FROM article_events ae JOIN events ev ON ev.id = ae.event_id
       WHERE ae.article_raw_id IN (SELECT value FROM json_each(?1))
         AND ev.id != ?2 AND ev.status != 'false_positive'`
    )
    .bind(JSON.stringify([...scores.keys()]), event.id)
    .all<MatchRow>();

  const best = new Map<string, { event: RelatedEvent; score: number }>();
  for (const { article_id, ...related } of rows.results ?? []) {
    const score = scores.get(article_id) ?? 0;
    if (score > (best.get(related.event_hash)?.score ?? 0)) best.set(related.event_hash, { event: related, score });
  }
  return keep(
    [...best.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, RELATED_LIMIT)
      .map((entry) => entry.event)
  );

  async function keep(related: RelatedEvent[]): Promise<RelatedEvent[]> {
    await setCacheBestEffort(cacheKey, related, env, RELATED_CACHE_TTL_SECONDS);
    return related;
  }
}
