import { requireAuthenticatedUser, requireScopes } from './middleware/auth';
import type { Env } from './types';
import type { AuthContext } from './middleware/auth';
import { NotFoundError, BadRequestError, ForbiddenError, RateLimitError, WriteRateLimitError } from './utils/errors';
import { applyClientRateLimit, type RateLimitInfo } from './middleware/rate-limit';
import { parseBody } from './middleware/body-limit';
import { createDbClient } from './db/client';

export function success(data: any, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ success: true, data }), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

export function error(message: string, status = 400, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ success: false, error: message }), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

/**
 * Per-client (IP) limits for community writes, D1-backed and counted per hour. They replace the
 * shared 100/min public limit on these routes. Vote PUT and DELETE share one counter.
 */
export const COMMUNITY_WRITE_WINDOW_SECONDS = 3600;
export const COMMUNITY_WRITE_LIMITS = {
  post: { endpoint: 'community:write:post', max: 5 },
  reply: { endpoint: 'community:write:reply', max: 10 },
  vote: { endpoint: 'community:write:vote', max: 60 },
  report: { endpoint: 'community:write:report', max: 10 },
  // PUT and DELETE /api/v1/reactions share this counter; it is separate from the vote counter.
  reaction: { endpoint: 'community:write:reaction', max: 60 },
} as const;
export type CommunityWriteKind = keyof typeof COMMUNITY_WRITE_LIMITS;

/** Distinct reporters needed to auto-flag a post. */
export const COMMUNITY_REPORT_FLAG_THRESHOLD = 5;

/** Count one write against the client's hourly limit; throws a 429 (with Retry-After) past the max. */
export async function applyCommunityWriteLimit(request: Request, env: Env, kind: CommunityWriteKind): Promise<RateLimitInfo> {
  const { endpoint, max } = COMMUNITY_WRITE_LIMITS[kind];
  try {
    return await applyClientRateLimit(request, endpoint, COMMUNITY_WRITE_WINDOW_SECONDS, max, env);
  } catch (err) {
    if (err instanceof RateLimitError) throw new WriteRateLimitError(err.message, err.retryAfter);
    throw err;
  }
}

/**
 * community_posts, community_votes and community_reports reference users(id), and the
 * cookie-bound visitor id only becomes a users row on routes that call getOrCreateUser
 * (profile, feed). Call this right before a write so a brand-new visitor does not hit a
 * foreign-key failure. Existing rows are left as they are, apart from the same
 * last_active_at refresh every other route performs.
 */
export async function ensureUserRow(env: Env, userId: string): Promise<void> {
  await createDbClient(env).getOrCreateUser(userId);
}

function requireString(val: any, name: string): string {
  if (typeof val !== 'string' || !val.trim()) throw new BadRequestError(`Missing or invalid field: ${name}`);
  const trimmed = val.trim();
  if (trimmed === '') throw new BadRequestError(`${name} cannot be empty`);
  return trimmed;
}

const COMMUNITY_CURSOR_ID_PATTERN = /^[a-zA-Z0-9-]+$/;
const COMMUNITY_CURSOR_MAX_ID_LENGTH = 128;

export interface ParsedCommunityCursor {
  createdAt: number;
  postId: string;
}

/**
 * Parse the opaque community listing cursor (`<created_at>_<id>`), where
 * `created_at` is a non-negative safe integer and `id` matches `[a-zA-Z0-9-]+`
 * without underscores. Rejects empty, repeated, non-numeric, negative,
 * multi-part, or unsafe-integer cursors with `BadRequestError` (400).
 */
export function parseCommunityCursor(searchParams: URLSearchParams): ParsedCommunityCursor | null {
  const values = searchParams.getAll('cursor');
  if (values.length === 0) return null;
  if (values.length > 1) {
    throw new BadRequestError('cursor must not be repeated');
  }

  const raw = values[0];
  const underscoreIndex = raw.indexOf('_');
  if (underscoreIndex === -1) {
    throw new BadRequestError('Invalid cursor format');
  }

  const createdAtPart = raw.slice(0, underscoreIndex);
  const postIdPart = raw.slice(underscoreIndex + 1);

  if (!/^\d+$/.test(createdAtPart)) {
    throw new BadRequestError('Invalid cursor format');
  }

  const createdAt = Number(createdAtPart);
  if (!Number.isSafeInteger(createdAt)) {
    throw new BadRequestError('Invalid cursor format');
  }

  if (
    postIdPart.length === 0 ||
    postIdPart.length > COMMUNITY_CURSOR_MAX_ID_LENGTH ||
    !COMMUNITY_CURSOR_ID_PATTERN.test(postIdPart)
  ) {
    throw new BadRequestError('Invalid cursor format');
  }

  return { createdAt, postId: postIdPart };
}

export async function handleGetCommunityPosts(request: Request, env: Env, eventHash: string): Promise<Response> {
  const url = new URL(request.url);
  const parsedCursor = parseCommunityCursor(url.searchParams);
  
  const event = await env.DB.prepare('SELECT id FROM events WHERE event_hash = ?').bind(eventHash).first<{ id: number }>();
  if (!event) throw new NotFoundError('Event not found');
  
  // Profiles are created lazily, so an author may have none: LEFT JOIN keeps
  // their posts, shown as "Anonymous reader" with a null public id. Nothing is
  // derived from user_id, which is never returned.
  let q = `
    SELECT p.id, p.body, p.created_at, p.edited_at, p.context_anchor_type, p.context_anchor_id,
           u.public_id as author_public_id, COALESCE(u.display_name, 'Anonymous reader') as author_display_name,
           (SELECT COUNT(*) FROM community_votes v WHERE v.post_id = p.id) as upvotes,
           (SELECT COUNT(*) FROM community_posts r WHERE r.parent_id = p.id AND r.status IN ('active', 'flagged')) as reply_count
    FROM community_posts p
    LEFT JOIN user_profiles u ON p.user_id = u.user_id
    WHERE p.event_id = ? AND p.parent_id IS NULL AND p.status IN ('active', 'flagged')
  `;
  const params: any[] = [event.id];
  
  if (parsedCursor) {
    q += ` AND (p.created_at < ? OR (p.created_at = ? AND p.id < ?))`;
    params.push(parsedCursor.createdAt, parsedCursor.createdAt, parsedCursor.postId);
  }
  
  q += ` ORDER BY p.created_at DESC, p.id DESC LIMIT 50`;
  
  const postsRes = await env.DB.prepare(q).bind(...params).all();
  const posts = postsRes.results ?? [];
  
  let nextCursor = null;
  if (posts.length === 50) {
    const last = posts[posts.length - 1] as any;
    nextCursor = `${last.created_at}_${last.id}`;
  }
  
  return success({ items: posts, next_cursor: nextCursor }, 200, {
    'Cache-Control': 'public, s-maxage=60'
  });
}

export async function handleCreateCommunityPost(request: Request, env: Env, auth: AuthContext, eventHash: string): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = (await parseBody(request, false)) as any;
  const text = requireString(body.body, 'body');
  if (text.length > 5000) throw new BadRequestError('Body exceeds 5000 characters');
  
  const anchorType = body.anchor_type ? requireString(body.anchor_type, 'anchor_type') : null;
  const anchorId = body.anchor_id ? requireString(body.anchor_id, 'anchor_id') : null;
  
  const event = await env.DB.prepare('SELECT id FROM events WHERE event_hash = ?').bind(eventHash).first<{ id: number }>();
  if (!event) throw new NotFoundError('Event not found');
  
  if (anchorType === 'article') {
    if (!anchorId) throw new BadRequestError('anchor_id required for anchor_type article');
    const article = await env.DB.prepare('SELECT 1 FROM article_events WHERE article_raw_id = ? AND event_id = ?').bind(anchorId, event.id).first();
    if (!article) throw new BadRequestError('Invalid cross-event or nonexistent anchor');
  } else if (anchorType === 'source') {
    if (!anchorId) throw new BadRequestError('anchor_id required for anchor_type source');
    const source = await env.DB.prepare('SELECT 1 FROM article_events ae JOIN articles_raw a ON ae.article_raw_id = a.id JOIN sources s ON a.source_id = s.id WHERE ae.event_id = ? AND s.name = ?').bind(event.id, anchorId).first();
    if (!source) throw new BadRequestError('Invalid cross-event or nonexistent anchor');
  } else if (anchorType === 'claim') {
    if (!anchorId) throw new BadRequestError('anchor_id required for anchor_type claim');
    const claim = await env.DB.prepare('SELECT 1 FROM event_claim_comparisons WHERE id = ? AND event_id = ?').bind(anchorId, event.id).first();
    if (!claim) throw new BadRequestError('Invalid cross-event or nonexistent anchor');
  } else if (anchorType) {
    throw new BadRequestError('Unsupported anchor type');
  }
  
  await ensureUserRow(env, userId);
  const postId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO community_posts (id, event_id, user_id, parent_id, body, status, context_anchor_type, context_anchor_id)
     VALUES (?, ?, ?, NULL, ?, 'active', ?, ?)`
  ).bind(postId, event.id, userId, text, anchorType, anchorId).run();
  
  return success({ id: postId }, 201);
}

export async function handleGetCommunityReplies(_request: Request, env: Env, postId: string): Promise<Response> {
  // Same author handling as handleGetCommunityPosts.
  const q = `
    SELECT p.id, p.body, p.created_at, p.edited_at,
           u.public_id as author_public_id, COALESCE(u.display_name, 'Anonymous reader') as author_display_name,
           (SELECT COUNT(*) FROM community_votes v WHERE v.post_id = p.id) as upvotes
    FROM community_posts p
    LEFT JOIN user_profiles u ON p.user_id = u.user_id
    WHERE p.parent_id = ? AND p.status IN ('active', 'flagged')
    ORDER BY p.created_at ASC LIMIT 100
  `;
  const replies = await env.DB.prepare(q).bind(postId).all();
  return success({ items: replies.results ?? [] }, 200, {
    'Cache-Control': 'public, s-maxage=60'
  });
}

export async function handleCreateCommunityReply(request: Request, env: Env, auth: AuthContext, postId: string): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = (await parseBody(request, false)) as any;
  const text = requireString(body.body, 'body');
  if (text.length > 5000) throw new BadRequestError('Body exceeds 5000 characters');
  
  const parent = await env.DB.prepare("SELECT id, event_id, parent_id FROM community_posts WHERE id = ? AND status IN ('active', 'flagged')").bind(postId).first<{ id: string, event_id: number, parent_id: string | null }>();
  if (!parent) throw new NotFoundError('Parent post not found');
  if (parent.parent_id !== null) throw new BadRequestError('Excessive nesting. Replies can only be to top-level posts.');
  
  await ensureUserRow(env, userId);
  const replyId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO community_posts (id, event_id, user_id, parent_id, body, status)
     VALUES (?, ?, ?, ?, ?, 'active')`
  ).bind(replyId, parent.event_id, userId, parent.id, text).run();
  
  return success({ id: replyId }, 201);
}

export async function handleEditCommunityPost(request: Request, env: Env, auth: AuthContext, postId: string): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = (await parseBody(request, false)) as any;
  const text = requireString(body.body, 'body');
  if (text.length > 5000) throw new BadRequestError('Body exceeds 5000 characters');
  
  const post = await env.DB.prepare('SELECT user_id, status FROM community_posts WHERE id = ?').bind(postId).first<{ user_id: string, status: string }>();
  if (!post) throw new NotFoundError('Post not found');
  if (post.user_id !== userId) throw new ForbiddenError('Not owner');
  if (post.status !== 'active') throw new ForbiddenError('Cannot edit locked post');
  
  await env.DB.prepare(
    `UPDATE community_posts SET body = ?, edited_at = unixepoch(), edit_count = edit_count + 1 WHERE id = ?`
  ).bind(text, postId).run();
  
  return success(null);
}

export async function handleDeleteCommunityPost(_request: Request, env: Env, auth: AuthContext, postId: string): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const post = await env.DB.prepare('SELECT user_id, status FROM community_posts WHERE id = ?').bind(postId).first<{ user_id: string, status: string }>();
  if (!post) throw new NotFoundError('Post not found');
  
  if (post.user_id !== userId) throw new ForbiddenError('Not owner');
  if (post.status === 'deleted') return success(null);
  
  await env.DB.prepare(`UPDATE community_posts SET status = 'deleted' WHERE id = ?`).bind(postId).run();
  
  await env.DB.prepare(
    `INSERT INTO moderation_audits (post_id, actor, actor_role, previous_state, new_state, reason) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(postId, userId, 'USER', post.status, 'deleted', 'User deleted own post').run();
  
  return success(null);
}

export async function handleVoteCommunityPost(_request: Request, env: Env, auth: AuthContext, postId: string, isDelete: boolean): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const post = await env.DB.prepare('SELECT status FROM community_posts WHERE id = ?').bind(postId).first<{ status: string }>();
  if (!post) throw new NotFoundError('Post not found');
  if (post.status !== 'active' && post.status !== 'flagged') throw new ForbiddenError('Cannot interact with this post');

  if (isDelete) {
    await env.DB.prepare('DELETE FROM community_votes WHERE post_id = ? AND user_id = ?').bind(postId, userId).run();
  } else {
    await ensureUserRow(env, userId);
    await env.DB.prepare(
      'INSERT OR IGNORE INTO community_votes (post_id, user_id, vote_type) VALUES (?, ?, ?)'
    ).bind(postId, userId, 'upvote').run();
  }
  return success(null);
}

export async function handleReportCommunityPost(request: Request, env: Env, auth: AuthContext, postId: string): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const body = (await parseBody(request, false)) as any;
  const reason = requireString(body.reason, 'reason');
  
  const post = await env.DB.prepare('SELECT status FROM community_posts WHERE id = ?').bind(postId).first<{ status: string }>();
  if (!post) throw new NotFoundError('Post not found');
  
  await ensureUserRow(env, userId);
  // One report per (post, user): the table's PRIMARY KEY (post_id, user_id) plus INSERT OR IGNORE
  // keeps the first report. A repeat from the same user changes nothing and cannot add to the count.
  const inserted = await env.DB.prepare(
    'INSERT OR IGNORE INTO community_reports (post_id, user_id, reason) VALUES (?, ?, ?)'
  ).bind(postId, userId, reason).run();
  if ((inserted.meta?.changes ?? 1) === 0) return success(null);

  const reports = await env.DB.prepare(
    'SELECT COUNT(DISTINCT user_id) as count FROM community_reports WHERE post_id = ?'
  ).bind(postId).first<{ count: number }>();
  if (reports && reports.count >= COMMUNITY_REPORT_FLAG_THRESHOLD && post.status === 'active') {
    await env.DB.prepare(`UPDATE community_posts SET status = 'flagged' WHERE id = ? AND status = 'active'`).bind(postId).run();
    await env.DB.prepare(
      `INSERT INTO moderation_audits (post_id, actor, actor_role, previous_state, new_state, reason) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(postId, 'SYSTEM', 'SYSTEM', 'active', 'flagged', 'Report threshold reached').run();
  }

  return success(null);
}

export async function handleGetMyInteractions(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  const url = new URL(request.url);
  const eventHash = url.searchParams.get('event_hash');
  
  let eventCondition = "";
  let params: (string|number)[] = [userId];
  
  if (eventHash) {
    const event = await env.DB.prepare('SELECT id FROM events WHERE event_hash = ?').bind(eventHash).first<{ id: number }>();
    if (event) {
      eventCondition = " AND p.event_id = ?";
      params.push(event.id);
    }
  }

  const votesRes = await env.DB.prepare(`
    SELECT v.post_id 
    FROM community_votes v 
    JOIN community_posts p ON v.post_id = p.id
    WHERE v.user_id = ? ${eventCondition}
  `).bind(...params).all<{ post_id: string }>();

  const reportsRes = await env.DB.prepare(`
    SELECT r.post_id 
    FROM community_reports r 
    JOIN community_posts p ON r.post_id = p.id
    WHERE r.user_id = ? ${eventCondition}
  `).bind(...params).all<{ post_id: string }>();
  
  return success({
    upvoted: (votesRes.results ?? []).map(v => v.post_id),
    reported: (reportsRes.results ?? []).map(r => r.post_id)
  }, 200, {
    'Cache-Control': 'private, no-store'
  });
}

export async function handleModerateCommunityPost(request: Request, env: Env, auth: AuthContext, postId: string): Promise<Response> {
  const body = (await parseBody(request, false)) as any;
  const newState = requireString(body.status, 'status');
  
  if (!['active', 'flagged', 'hidden', 'deleted'].includes(newState)) {
    throw new BadRequestError('Invalid status transition');
  }

  const post = await env.DB.prepare('SELECT status FROM community_posts WHERE id = ?').bind(postId).first<{ status: string }>();
  if (!post) throw new NotFoundError('Post not found');
  
  if (post.status === newState) {
    return success(null);
  }
  
  if (post.status === 'deleted') {
    throw new BadRequestError('Cannot transition from deleted state');
  }
  
  if (post.status === 'hidden' && newState === 'flagged') {
    throw new BadRequestError('Cannot transition from hidden to flagged');
  }

  const reason = body.reason && typeof body.reason === 'string' ? body.reason : 'Moderation action';
  
  let actorRole = 'UNKNOWN';
  if (auth.scopes.includes('admin')) {
    actorRole = 'ADMIN';
  } else if (auth.scopes.includes('moderator')) {
    actorRole = 'MODERATOR';
  } else if (auth.scopes.includes('internal')) {
    actorRole = 'SYSTEM';
  }

  await env.DB.prepare(`UPDATE community_posts SET status = ? WHERE id = ?`).bind(newState, postId).run();
  
  await env.DB.prepare(
    `INSERT INTO moderation_audits (post_id, actor, actor_role, previous_state, new_state, reason) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(postId, auth.identifier, actorRole, post.status, newState, reason).run();

  return success(null);
}

export async function computeCommunityMetrics(env: Env, eventId: number) {
  const lifetime = await env.DB.prepare(`
    SELECT 
      COUNT(id) as total_posts,
      COUNT(DISTINCT user_id) as total_users
    FROM community_posts
    WHERE event_id = ? AND status = 'active'
  `).bind(eventId).first<{ total_posts: number, total_users: number }>();

  const now = Math.floor(Date.now() / 1000);
  const oneDayAgo = now - 24 * 3600;
  const twoDaysAgo = now - 48 * 3600;

  const last24h = await env.DB.prepare(`
    SELECT 
      COUNT(id) as posts_24h,
      COUNT(DISTINCT user_id) as users_24h
    FROM community_posts
    WHERE event_id = ? AND status = 'active' AND created_at >= ?
  `).bind(eventId, oneDayAgo).first<{ posts_24h: number, users_24h: number }>();

  const prev24h = await env.DB.prepare(`
    SELECT COUNT(id) as posts_prev_24h
    FROM community_posts
    WHERE event_id = ? AND status = 'active' AND created_at >= ? AND created_at < ?
  `).bind(eventId, twoDaysAgo, oneDayAgo).first<{ posts_prev_24h: number }>();

  const postsLast24h = last24h?.posts_24h || 0;
  const participantsLast24h = last24h?.users_24h || 0;
  const postsPrev24h = prev24h?.posts_prev_24h || 0;
  
  const momentumScore = (postsLast24h / Math.max(1, postsPrev24h)) * participantsLast24h;

  await env.DB.prepare(`
    INSERT INTO community_metrics_snapshots 
      (event_id, lifetime_posts, lifetime_participants, posts_last_24h, participants_last_24h, momentum_score, last_computed_at)
    VALUES (?, ?, ?, ?, ?, ?, unixepoch())
    ON CONFLICT(event_id) DO UPDATE SET
      lifetime_posts = excluded.lifetime_posts,
      lifetime_participants = excluded.lifetime_participants,
      posts_last_24h = excluded.posts_last_24h,
      participants_last_24h = excluded.participants_last_24h,
      momentum_score = excluded.momentum_score,
      last_computed_at = excluded.last_computed_at
  `).bind(
    eventId,
    lifetime?.total_posts || 0,
    lifetime?.total_users || 0,
    postsLast24h,
    participantsLast24h,
    momentumScore
  ).run();

  return await env.DB.prepare(`SELECT * FROM community_metrics_snapshots WHERE event_id = ?`).bind(eventId).first();
}

export async function handleGenerateCommunityIntelligence(_request: Request, env: Env, auth: AuthContext, eventHash: string): Promise<Response> {
  requireScopes(auth, ['internal', 'admin']);

  const event = await env.DB.prepare('SELECT id FROM events WHERE event_hash = ?').bind(eventHash).first<{ id: number }>();
  if (!event) throw new NotFoundError('Event not found');

  const snapshot = await computeCommunityMetrics(env, event.id);

  return success({ metrics: (({ event_id, ...rest }) => rest)(snapshot as any) }, 200);
}

export async function handleGetCommunityIntelligence(_request: Request, env: Env, eventHash: string): Promise<Response> {
  const event = await env.DB.prepare('SELECT id FROM events WHERE event_hash = ?').bind(eventHash).first<{ id: number }>();
  if (!event) throw new NotFoundError('Event not found');

  let snapshot = await env.DB.prepare(`SELECT * FROM community_metrics_snapshots WHERE event_id = ?`).bind(event.id).first();
  
  if (!snapshot) {
    snapshot = {
      event_id: event.id,
      lifetime_posts: 0,
      lifetime_participants: 0,
      posts_last_24h: 0,
      participants_last_24h: 0,
      momentum_score: 0.0,
      last_computed_at: Math.floor(Date.now() / 1000)
    };
  }

  const { event_id, ...publicMetrics } = snapshot as any;

  // Dynamically revalidate approved signals
  const validSignalsRes = await env.DB.prepare(`
    SELECT s.type, s.content, COUNT(DISTINCT p.id) as evidence_count
    FROM community_signals s
    JOIN community_signal_evidence e ON s.id = e.signal_id
    JOIN community_posts p ON e.post_id = p.id AND p.status = 'active' AND p.event_id = s.event_id
    WHERE s.event_id = ? AND s.status = 'approved'
    GROUP BY s.id
    HAVING COUNT(DISTINCT p.id) >= 3 AND COUNT(DISTINCT p.user_id) >= 3
  `).bind(event.id).all<{ type: string, content: string, evidence_count: number }>();

  const publicSignals = validSignalsRes.results || [];

  return success({ metrics: publicMetrics, signals: publicSignals }, 200, {
    'Cache-Control': 'public, s-maxage=300'
  });
}

import { transitionSignalState, listCandidateSignals, CANDIDATE_LIST_MAX_LIMIT, type SignalStatus } from './db/community-signals';

const REVIEW_STATUSES: readonly SignalStatus[] = ['approved', 'rejected', 'stale', 'invalidated'];
const MAX_REVIEW_REASON_LENGTH = 1000;
const DEFAULT_CANDIDATE_LIMIT = 20;

export async function handleReviewSignal(request: Request, env: Env, auth: AuthContext, eventHash: string, signalId: string): Promise<Response> {
  const userId = requireAuthenticatedUser(auth);
  // The recorded reviewer must be the identity configured on the authenticated token
  // (pipeline_tokens.name), so one token cannot sign reviews as another reviewer.
  if (userId !== auth.tokenName) throw new ForbiddenError('Reviewer identity does not match the authenticated token');
  const body = (await parseBody(request, false)) as any;
  if (!body || typeof body !== 'object') throw new BadRequestError('Request body must be a JSON object');
  const newStatus = requireString(body.status, 'status') as SignalStatus;
  if (!REVIEW_STATUSES.includes(newStatus)) throw new BadRequestError(`status must be one of: ${REVIEW_STATUSES.join(', ')}`);
  const reason = body.reason ?? undefined;
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > MAX_REVIEW_REASON_LENGTH)) {
    throw new BadRequestError(`reason must be a string of at most ${MAX_REVIEW_REASON_LENGTH} characters`);
  }

  const event = await env.DB.prepare('SELECT id FROM events WHERE event_hash = ?').bind(eventHash).first<{ id: number }>();
  if (!event) throw new NotFoundError('Event not found');

  await transitionSignalState(env.DB, event.id, signalId, newStatus, userId, reason);
  
  return success(null);
}

/**
 * Internal (internal + admin scopes, enforced by the router): candidate signals awaiting review.
 */
export async function handleListCandidateSignals(request: Request, env: Env, eventHash: string): Promise<Response> {
  const limitParam = new URL(request.url).searchParams.get('limit');
  const limit = limitParam === null ? DEFAULT_CANDIDATE_LIMIT : Number(limitParam);
  if (!Number.isInteger(limit) || limit < 1 || limit > CANDIDATE_LIST_MAX_LIMIT) {
    throw new BadRequestError(`limit must be an integer between 1 and ${CANDIDATE_LIST_MAX_LIMIT}`);
  }

  const event = await env.DB.prepare('SELECT id FROM events WHERE event_hash = ?').bind(eventHash).first<{ id: number }>();
  if (!event) throw new NotFoundError('Event not found');

  const { candidates, has_more } = await listCandidateSignals(env.DB, event.id, limit);
  return success({ candidates, has_more, limit }, 200, { 'Cache-Control': 'no-store' });
}
