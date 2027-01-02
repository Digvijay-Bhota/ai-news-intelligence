/**
 * Event search by meaning: embed the query and find the closest articles in the
 * semantic index. Falls back to matching words in event titles when the index is
 * off, fails, or finds nothing.
 */

import type { Env } from '../types';
import { checkGlobalRateLimit } from './rate-limiter';
import { EMBEDDING_MODEL, EMBEDDING_POOLING, semanticIndexEnabled } from '../tasks/semantic-index';

export const SEARCH_MIN_QUERY = 2;
export const SEARCH_MAX_QUERY = 100;
export const SEARCH_LIMIT = 10;
/** Searches per visitor per rate-limit window (a minute), far below the public read default. */
export const SEARCH_MAX_PER_WINDOW = 10;
/**
 * Word matches per day, all visitors together: this search's and the feed's text filter.
 * Each can read a few thousand rows, so this keeps them to about 2M of the free plan's 5M
 * D1 rows. Past it, both answer 429; searches that meaning answers are not affected.
 */
export const WORD_MATCH_DAILY_MAX = 500;
export const WORD_MATCH_RATE_ENDPOINT = 'search:word-match';

/** Counts one word match against the day's shared budget; throws a 429 once it is spent. */
export async function checkWordMatchBudget(env: Env): Promise<void> {
  await checkGlobalRateLimit(WORD_MATCH_RATE_ENDPOINT, 86_400, WORD_MATCH_DAILY_MAX, env);
}
/**
 * Cosine score below which a match is not shown. Checked against 976 indexed articles on
 * 2027-01-02: good matches for one-word searches score as low as 0.6, so raising this hides them.
 */
export const SEARCH_MIN_SCORE = 0.6;
/**
 * A result more than this far below the best one is dropped. Scores differ a lot between
 * searches, so a strong best match can trim a loose tail that the fixed floor lets through.
 */
export const SEARCH_MAX_DROP = 0.1;
/** Recommended by the model's authors for short queries (not for the documents). */
export const QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';
const MATCHES = 40;
/** The word match reads at most this many of the newest events (D1 read quota). */
const KEYWORD_SCAN = 2_000;

export interface SearchHit {
  event_hash: string;
  title: string;
  started_at: number | null;
}

export interface SearchOutcome {
  mode: 'meaning' | 'keyword';
  results: SearchHit[];
}

async function meaningSearch(env: Env, query: string): Promise<SearchHit[]> {
  const ai = env.AI;
  const index = env.ARTICLE_INDEX;
  if (!semanticIndexEnabled(env) || !ai || !index) return [];

  const response = (await ai.run(EMBEDDING_MODEL, {
    text: [QUERY_PREFIX + query],
    pooling: EMBEDDING_POOLING,
  })) as { data?: number[][] };
  const vector = response.data?.[0];
  if (!vector) return [];

  const { matches } = await index.query(vector, { topK: MATCHES });
  const scores = new Map<number, number>();
  for (const match of matches) {
    if (match.score >= SEARCH_MIN_SCORE) scores.set(Number(match.id), match.score);
  }
  if (scores.size === 0) return [];

  const rows = await env.DB.prepare(
    `SELECT ae.article_raw_id AS article_id, ev.event_hash, ev.title, ev.started_at
     FROM article_events ae JOIN events ev ON ev.id = ae.event_id
     WHERE ae.article_raw_id IN (SELECT value FROM json_each(?1)) AND ev.status = 'active'`
  )
    .bind(JSON.stringify([...scores.keys()]))
    .all<SearchHit & { article_id: number }>();

  const best = new Map<string, { hit: SearchHit; score: number }>();
  for (const { article_id, ...hit } of rows.results ?? []) {
    const score = scores.get(article_id) ?? 0;
    if (score > (best.get(hit.event_hash)?.score ?? 0)) best.set(hit.event_hash, { hit, score });
  }
  const ranked = [...best.values()].sort((a, b) => b.score - a.score);
  const lowest = (ranked[0]?.score ?? 0) - SEARCH_MAX_DROP;
  return ranked
    .filter((entry) => entry.score >= lowest)
    .slice(0, SEARCH_LIMIT)
    .map((entry) => entry.hit);
}

async function keywordSearch(env: Env, query: string): Promise<SearchHit[]> {
  const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
  const rows = await env.DB.prepare(
    `SELECT event_hash, title, started_at FROM events
     WHERE id > (SELECT COALESCE(MAX(id), 0) FROM events) - ?2
       AND +status = 'active' AND title LIKE ?1 ESCAPE '\\'
     ORDER BY id DESC
     LIMIT ?3`
  )
    .bind(pattern, KEYWORD_SCAN, SEARCH_LIMIT)
    .all<SearchHit>();
  return rows.results ?? [];
}

export async function searchEvents(env: Env, query: string): Promise<SearchOutcome> {
  try {
    const results = await meaningSearch(env, query);
    if (results.length > 0) return { mode: 'meaning', results };
  } catch (err) {
    console.error('Meaning search failed:', err instanceof Error ? err.message : 'unknown error');
  }
  await checkWordMatchBudget(env);
  return { mode: 'keyword', results: await keywordSearch(env, query) };
}
