/**
 * Reactions on stories (events) and community posts: the closed sets, input
 * parsing, and the hourly counts precompute.
 *
 * Public counts never touch D1 on a request. At the end of each hourly run
 * `precomputeReactionCounts` counts the reactions on the events of the
 * precomputed events lists (and on the posts of those events) with one D1
 * statement and writes one KV value; GET /api/v1/reactions/counts only reads
 * that value, and a missing value or target is all zeros.
 */

import { BadRequestError } from './errors';
import type { Env } from '../types';
import { getCache, setCache } from './cache';
import { EVENTS_CACHE_TTL_SECONDS, EVENTS_PRECOMPUTE_INTERNAL_CAP } from './events-cache';
import { stripHtml } from './html-entities';

export const REACTION_TARGET_TYPES = ['story', 'post'] as const;
export type ReactionTargetType = (typeof REACTION_TARGET_TYPES)[number];

/** The closed reaction sets. Mirrors the CHECK in d1/schema.sql (migration 0019). */
export const REACTION_IDS = {
  story: ['insightful', 'important', 'watching', 'skeptical'],
  post: ['like', 'dislike'],
} as const satisfies Record<ReactionTargetType, readonly string[]>;

/** Display glyph of each reaction (the frontend renders these; the API only stores ids). */
export const REACTION_EMOJI: Record<string, string> = {
  insightful: '💡',
  important: '📌',
  watching: '👀',
  skeptical: '🤔',
  like: '👍',
  dislike: '👎',
};

/** Event hashes and post ids: the same character set the router accepts in paths. */
const TARGET_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

/** Targets per GET /api/v1/reactions/mine, and per GET /api/v1/reactions/counts. */
export const REACTIONS_MINE_MAX_TARGETS = 50;
export const REACTIONS_COUNTS_MAX_TARGETS = 100;

export interface ReactionTarget {
  type: ReactionTargetType;
  id: string;
}

export const targetKey = (type: ReactionTargetType, id: string): string => `${type}:${id}`;

/**
 * Tags stripped (and entities decoded, as for suggestions), then trimmed. Anything that is not a
 * string is null. Error messages never echo the input.
 */
function cleanString(value: unknown): string | null {
  return typeof value === 'string' ? stripHtml(value).trim() : null;
}

export function parseTargetType(value: unknown): ReactionTargetType {
  const cleaned = cleanString(value);
  if (cleaned === null || !(REACTION_TARGET_TYPES as readonly string[]).includes(cleaned)) {
    throw new BadRequestError(`target_type must be one of: ${REACTION_TARGET_TYPES.join(', ')}`);
  }
  return cleaned as ReactionTargetType;
}

export function parseTargetId(value: unknown): string {
  const cleaned = cleanString(value);
  if (cleaned === null || !TARGET_ID_PATTERN.test(cleaned)) {
    throw new BadRequestError('target_id must be 1 to 128 letters, digits, "-" or "_"');
  }
  return cleaned;
}

export function parseReaction(type: ReactionTargetType, value: unknown): string {
  const cleaned = cleanString(value);
  if (cleaned === null || !(REACTION_IDS[type] as readonly string[]).includes(cleaned)) {
    throw new BadRequestError(`reaction for a ${type} must be one of: ${REACTION_IDS[type].join(', ')}`);
  }
  return cleaned;
}

/** `?targets=story:<hash>,post:<id>`: 1 to `max` distinct targets, each valid. Anything else is a 400. */
export function parseTargetsParam(searchParams: URLSearchParams, max: number): ReactionTarget[] {
  const values = searchParams.getAll('targets');
  if (values.length !== 1) throw new BadRequestError('targets must be given exactly once');
  const cleaned = cleanString(values[0]);
  if (!cleaned) throw new BadRequestError('targets must not be empty');

  const seen = new Set<string>();
  const targets: ReactionTarget[] = [];
  for (const part of cleaned.split(',')) {
    const colon = part.indexOf(':');
    if (colon === -1) throw new BadRequestError('Each target must look like <target_type>:<target_id>');
    const type = parseTargetType(part.slice(0, colon));
    const id = parseTargetId(part.slice(colon + 1));
    const key = targetKey(type, id);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ type, id });
    if (targets.length > max) throw new BadRequestError(`At most ${max} targets per request`);
  }
  return targets;
}

// ─── Counts in KV ────────────────────────────────────────

export const REACTION_COUNTS_KEY = 'reaction_counts:v1';
/** Same lifetime as the events views: a stale value is served, never dropped. */
export const REACTION_COUNTS_TTL_SECONDS = EVENTS_CACHE_TTL_SECONDS;
/** Most (target, reaction) rows one run writes; a safety bound on the D1 result and the KV value. */
export const REACTION_COUNTS_MAX_ROWS = 5000;

/** `counts` holds only non-zero counts, keyed `story:<hash>` / `post:<id>`. */
export interface ReactionCountsValue {
  generated_at: number;
  counts: Record<string, Record<string, number>>;
}

/**
 * Counts of the reactions on the given events and on the posts (and replies) of those events that
 * are still visible. One statement: the story half reads only the listed events' primary-key
 * ranges, the post half only the reactions of those posts.
 */
export const REACTION_COUNTS_SQL = `
  SELECT 'story' AS target_type, target_id, reaction, COUNT(*) AS n
  FROM reactions
  WHERE target_type = 'story' AND target_id IN (SELECT value FROM json_each(?1))
  GROUP BY target_id, reaction
  UNION ALL
  SELECT 'post', target_id, reaction, COUNT(*)
  FROM reactions
  WHERE target_type = 'post' AND target_id IN (
    SELECT p.id
    FROM events e
    JOIN community_posts p ON p.event_id = e.id
    WHERE e.event_hash IN (SELECT value FROM json_each(?1)) AND p.status IN ('active', 'flagged')
  )
  GROUP BY target_id, reaction
  LIMIT ?2
`;

export interface ReactionCountsPrecomputeResult {
  /** Stories and posts that have at least one reaction in the written value. */
  stories: number;
  posts: number;
  written: boolean;
  /** The row bound was hit, so the value is incomplete. */
  truncated: boolean;
  /** Set when nothing was attempted. 'no_events': the events precompute did not list any event this run. */
  skipped: 'budget' | 'no_events' | null;
}

/**
 * 1 D1 statement + 1 KV put (one key, 24 a day), skipped if the run's internal subrequests
 * (`internalUsed`: D1 statements + KV operations so far) would pass EVENTS_PRECOMPUTE_INTERNAL_CAP.
 * Nothing is written when no event was listed, so a quiet run costs nothing. A D1 or KV error
 * throws; the caller wraps this in try/catch and a failure never fails the run.
 */
export async function precomputeReactionCounts(
  env: Env,
  nowSeconds: number,
  internalUsed: number,
  listedEventHashes: readonly string[] | null
): Promise<ReactionCountsPrecomputeResult> {
  if (!listedEventHashes || listedEventHashes.length === 0) {
    return { stories: 0, posts: 0, written: false, truncated: false, skipped: 'no_events' };
  }
  if (internalUsed + 2 > EVENTS_PRECOMPUTE_INTERNAL_CAP) {
    return { stories: 0, posts: 0, written: false, truncated: false, skipped: 'budget' };
  }

  const res = await env.DB.prepare(REACTION_COUNTS_SQL)
    .bind(JSON.stringify(listedEventHashes), REACTION_COUNTS_MAX_ROWS + 1)
    .all<{ target_type: ReactionTargetType; target_id: string; reaction: string; n: number }>();
  const rows = res.results ?? [];
  const truncated = rows.length > REACTION_COUNTS_MAX_ROWS;

  const counts: ReactionCountsValue['counts'] = {};
  const seen = { story: new Set<string>(), post: new Set<string>() };
  for (const row of rows.slice(0, REACTION_COUNTS_MAX_ROWS)) {
    const ids = REACTION_IDS[row.target_type] as readonly string[] | undefined;
    if (!ids || !ids.includes(row.reaction) || !(row.n > 0)) continue;
    (counts[targetKey(row.target_type, row.target_id)] ??= {})[row.reaction] = row.n;
    seen[row.target_type].add(row.target_id);
  }

  const value: ReactionCountsValue = { generated_at: nowSeconds, counts };
  await setCache(REACTION_COUNTS_KEY, value, env, REACTION_COUNTS_TTL_SECONDS);
  return { stories: seen.story.size, posts: seen.post.size, written: true, truncated, skipped: null };
}

/** Counts for the requested targets from the KV value. Every reaction id of the target's type is present, 0 if unknown. */
export function countsForTargets(
  value: ReactionCountsValue | null,
  targets: readonly ReactionTarget[]
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const { type, id } of targets) {
    const stored = value?.counts?.[targetKey(type, id)];
    const full: Record<string, number> = {};
    for (const reaction of REACTION_IDS[type]) {
      const n = stored?.[reaction];
      full[reaction] = typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0;
    }
    out[targetKey(type, id)] = full;
  }
  return out;
}

/** KV only. A missing, expired or unreadable value is null (all zeros); never D1. */
export async function readReactionCounts(env: Env): Promise<ReactionCountsValue | null> {
  const value = await getCache<ReactionCountsValue>(REACTION_COUNTS_KEY, env);
  return value && typeof value === 'object' && value.counts && typeof value.counts === 'object' ? value : null;
}
