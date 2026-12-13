/**
 * Reactions on stories and community posts (see utils/reactions.ts for the closed sets and the
 * counts precompute).
 *
 * - PUT /api/v1/reactions     set or change the visitor's reaction on a target
 * - DELETE /api/v1/reactions  remove it
 * - GET /api/v1/reactions/mine    the visitor's own reactions on up to 50 targets (private)
 * - GET /api/v1/reactions/counts  public counts, read from KV only
 *
 * Request bodies are never logged, and error messages never echo the input.
 */

import { requireAuthenticatedUser } from './middleware/auth';
import type { AuthContext } from './middleware/auth';
import { parseBody } from './middleware/body-limit';
import type { Env } from './types';
import { BadRequestError, ForbiddenError, NotFoundError, PayloadTooLargeError } from './utils/errors';
import { ensureUserRow, success } from './community';
import {
  REACTIONS_COUNTS_MAX_TARGETS,
  REACTIONS_MINE_MAX_TARGETS,
  countsForTargets,
  parseReaction,
  parseTargetId,
  parseTargetType,
  parseTargetsParam,
  readReactionCounts,
  targetKey,
  type ReactionTargetType,
} from './utils/reactions';

const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store' };

async function readJsonObject(request: Request, env: Env): Promise<Record<string, unknown>> {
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
  return body as Record<string, unknown>;
}

/** The target must exist (and a post must be visible), same rule as post votes. */
async function assertTargetExists(env: Env, type: ReactionTargetType, id: string): Promise<void> {
  if (type === 'story') {
    const event = await env.DB.prepare('SELECT 1 AS ok FROM events WHERE event_hash = ?1').bind(id).first();
    if (!event) throw new NotFoundError('Story not found');
    return;
  }
  const post = await env.DB.prepare('SELECT status FROM community_posts WHERE id = ?1').bind(id).first<{ status: string }>();
  if (!post) throw new NotFoundError('Post not found');
  if (post.status !== 'active' && post.status !== 'flagged') throw new ForbiddenError('Cannot interact with this post');
}

/** PUT: set the visitor's reaction on a target, or change it. One row per (target, visitor). */
export async function handleSetReaction(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = await readJsonObject(request, env);
  const type = parseTargetType(body.target_type);
  const id = parseTargetId(body.target_id);
  const reaction = parseReaction(type, body.reaction);

  await assertTargetExists(env, type, id);
  // reactions.user_id references users(id): a brand-new visitor has no users row yet.
  await ensureUserRow(env, userId);
  // Setting the reaction the visitor already has changes nothing (no row is written).
  await env.DB.prepare(
    `INSERT INTO reactions (target_type, target_id, user_id, reaction) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (target_type, target_id, user_id)
     DO UPDATE SET reaction = excluded.reaction, updated_at = unixepoch() WHERE reaction != excluded.reaction`
  ).bind(type, id, userId, reaction).run();

  return success({ target_type: type, target_id: id, reaction }, 200, PRIVATE_HEADERS);
}

/** DELETE: remove the visitor's reaction. Removing one that does not exist is a no-op (200). */
export async function handleRemoveReaction(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = await readJsonObject(request, env);
  const type = parseTargetType(body.target_type);
  const id = parseTargetId(body.target_id);

  await env.DB.prepare('DELETE FROM reactions WHERE target_type = ?1 AND target_id = ?2 AND user_id = ?3')
    .bind(type, id, userId).run();

  return success({ target_type: type, target_id: id, reaction: null }, 200, PRIVATE_HEADERS);
}

/**
 * The visitor's own reactions on the given targets. One statement: point lookups on the primary
 * key, at most REACTIONS_MINE_MAX_TARGETS of them.
 */
const MINE_SQL = `
  SELECT target_type, target_id, reaction FROM reactions
  WHERE target_type = 'story' AND user_id = ?1 AND target_id IN (SELECT value FROM json_each(?2))
  UNION ALL
  SELECT target_type, target_id, reaction FROM reactions
  WHERE target_type = 'post' AND user_id = ?1 AND target_id IN (SELECT value FROM json_each(?3))
`;

export async function handleGetMyReactions(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const targets = parseTargetsParam(new URL(request.url).searchParams, REACTIONS_MINE_MAX_TARGETS);
  const idsOf = (type: ReactionTargetType) => targets.filter((t) => t.type === type).map((t) => t.id);

  const res = await env.DB.prepare(MINE_SQL)
    .bind(userId, JSON.stringify(idsOf('story')), JSON.stringify(idsOf('post')))
    .all<{ target_type: ReactionTargetType; target_id: string; reaction: string }>();

  const reactions: Record<string, string> = {};
  for (const row of res.results ?? []) reactions[targetKey(row.target_type, row.target_id)] = row.reaction;
  return success({ reactions }, 200, PRIVATE_HEADERS);
}

/** Public counts. KV only: a missing value or target is all zeros and never falls back to D1. */
export async function handleGetReactionCounts(request: Request, env: Env): Promise<Response> {
  const targets = parseTargetsParam(new URL(request.url).searchParams, REACTIONS_COUNTS_MAX_TARGETS);
  const value = await readReactionCounts(env);
  return success(
    { counts: countsForTargets(value, targets), generated_at: value?.generated_at ?? null },
    200,
    { 'Cache-Control': 'public, s-maxage=60' }
  );
}
