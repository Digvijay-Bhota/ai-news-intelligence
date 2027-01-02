/**
 * Rate Limiting Utilities — Phase 0 (Canonical)
 *
 * Public API: IP-based rate limiting
 * Internal API: token_id + endpoint based rate limiting
 */

import type { Env } from '../types';
import { RateLimitError } from './errors';
import { publicReadLimiter } from './memory-rate-limiter';

const DEFAULT_PUBLIC_WINDOW = 60;
const DEFAULT_PUBLIC_MAX = 100;
const DEFAULT_INTERNAL_WINDOW = 60;
const DEFAULT_INTERNAL_MAX = 1000;

/**
 * Get client IP from request headers.
 */
export function getClientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ??
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

/**
 * Check public (IP-based) rate limit.
 */
export async function checkPublicRateLimit(
  request: Request,
  endpoint: string,
  env: Env
): Promise<{ allowed: boolean; remaining: number; resetAt: number; limit: number }> {
  const identifier = getClientIp(request);
  const windowSeconds = parseInt(
    env.PUBLIC_RATE_LIMIT_WINDOW_SECONDS || String(DEFAULT_PUBLIC_WINDOW),
    10
  );
  const maxRequests = parseInt(
    env.PUBLIC_RATE_LIMIT_MAX_REQUESTS || String(DEFAULT_PUBLIC_MAX),
    10
  );

  return checkRateLimit(identifier, endpoint, windowSeconds, maxRequests, env);
}

/**
 * Public rate limit for read-only GET routes (public and per-user): same client key (IP +
 * endpoint) and same configured window/maximum as checkPublicRateLimit, but
 * counted in isolate memory. No D1 and no KV operations. Limits are per isolate
 * (see memory-rate-limiter.ts). Never use this for routes that write.
 */
export function checkPublicReadRateLimit(
  request: Request,
  endpoint: string,
  env: Env,
  endpointMax?: number
): { allowed: boolean; remaining: number; resetAt: number; limit: number } {
  const windowSeconds = positiveInt(env.PUBLIC_RATE_LIMIT_WINDOW_SECONDS, DEFAULT_PUBLIC_WINDOW);
  const maxRequests = endpointMax ?? positiveInt(env.PUBLIC_RATE_LIMIT_MAX_REQUESTS, DEFAULT_PUBLIC_MAX);

  const result = publicReadLimiter.check(`${getClientIp(request)}|${endpoint}`, windowSeconds, maxRequests);
  if (!result.allowed) {
    throw new RateLimitError(`Rate limit exceeded. Retry after ${result.retryAfter}s.`, result.retryAfter);
  }
  return { allowed: true, remaining: result.remaining, resetAt: result.resetAt, limit: result.limit };
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = parseInt(value || String(fallback), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Check a per-client (IP-based) limit with an explicit window and maximum,
 * for endpoints that need a tighter limit than the public default.
 */
export async function checkClientRateLimit(
  request: Request,
  endpoint: string,
  windowSeconds: number,
  maxRequests: number,
  env: Env
): Promise<{ allowed: boolean; remaining: number; resetAt: number; limit: number }> {
  return checkRateLimit(getClientIp(request), endpoint, windowSeconds, maxRequests, env);
}

/**
 * One counter shared by all visitors, for capping a scarce resource (for example AI calls per
 * day). Windows longer than 24h would need pruneRateLimitLogs to keep rows longer.
 */
export async function checkGlobalRateLimit(
  endpoint: string,
  windowSeconds: number,
  maxRequests: number,
  env: Env
): Promise<{ allowed: boolean; remaining: number; resetAt: number; limit: number }> {
  return checkRateLimit('global', endpoint, windowSeconds, maxRequests, env);
}

/**
 * Check internal (token-based) rate limit.
 */
export async function checkInternalRateLimit(
  tokenId: string,
  endpoint: string,
  env: Env
): Promise<{ allowed: boolean; remaining: number; resetAt: number; limit: number }> {
  const windowSeconds = parseInt(
    env.INTERNAL_RATE_LIMIT_WINDOW_SECONDS || String(DEFAULT_INTERNAL_WINDOW),
    10
  );
  const maxRequests = parseInt(
    env.INTERNAL_RATE_LIMIT_MAX_REQUESTS || String(DEFAULT_INTERNAL_MAX),
    10
  );

  return checkRateLimit(tokenId, endpoint, windowSeconds, maxRequests, env);
}

/**
 * Core rate limit check backed by D1.
 */
async function checkRateLimit(
  identifier: string,
  endpoint: string,
  windowSeconds: number,
  maxRequests: number,
  env: Env
): Promise<{ allowed: boolean; remaining: number; resetAt: number; limit: number }> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / windowSeconds) * windowSeconds;
  const resetAt = windowStart + windowSeconds;

  const result = await env.DB.prepare(
    `INSERT INTO rate_limit_logs (identifier, endpoint, window_start, request_count)
     VALUES (?1, ?2, ?3, 1)
     ON CONFLICT DO UPDATE SET
       request_count = request_count + 1
     WHERE identifier = ?1 AND endpoint = ?2 AND window_start = ?3
     RETURNING request_count`
  )
    .bind(identifier, endpoint, windowStart)
    .first<{ request_count: number }>();

  // Fallback: if RETURNING not supported, query separately
  let count = result?.request_count ?? 1;
  if (!result) {
    const existing = await env.DB.prepare(
      `SELECT request_count FROM rate_limit_logs
       WHERE identifier = ?1 AND endpoint = ?2 AND window_start = ?3`
    )
      .bind(identifier, endpoint, windowStart)
      .first<{ request_count: number }>();
    count = existing?.request_count ?? 1;
  }

  const remaining = Math.max(0, maxRequests - count);
  const allowed = count <= maxRequests;

  if (!allowed) {
    throw new RateLimitError(
      `Rate limit exceeded. Retry after ${resetAt - now}s.`,
      resetAt - now
    );
  }

  return { allowed, remaining, resetAt, limit: maxRequests };
}

/**
 * Get current rate limit status.
 */
export async function getRateLimitStatus(
  identifier: string,
  endpoint: string,
  windowSeconds: number,
  maxRequests: number,
  env: Env
): Promise<{ limit: number; remaining: number; resetAt: number }> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / windowSeconds) * windowSeconds;
  const resetAt = windowStart + windowSeconds;

  const result = await env.DB.prepare(
    `SELECT request_count FROM rate_limit_logs
     WHERE identifier = ?1 AND endpoint = ?2 AND window_start = ?3`
  )
    .bind(identifier, endpoint, windowStart)
    .first<{ request_count: number }>();

  const count = result?.request_count ?? 0;
  return {
    limit: maxRequests,
    remaining: Math.max(0, maxRequests - count),
    resetAt,
  };
}

const RATE_LIMIT_RETENTION_FLOOR_SECONDS = 24 * 3600;
/** Window used by the suggestion box (router.ts SUGGESTION_RATE_WINDOW_SECONDS). */
const LONGEST_FIXED_WINDOW_SECONDS = 3600;
export const RATE_LIMIT_PRUNE_BATCH = 2000;

function windowSetting(value: string | undefined, fallback: number): number {
  const n = parseInt(value || String(fallback), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Delete rate_limit_logs rows older than max(longest rate-limit window, 24h),
 * at most RATE_LIMIT_PRUNE_BATCH rows per call. Returns the number deleted.
 *
 * Safe for rate limiting: every decision reads only the row for the current
 * window (window_start = floor(now / window) * window, no older than one
 * window ago), so rows older than the retention are never consulted.
 *
 * One statement. The subquery takes the oldest RATE_LIMIT_PRUNE_BATCH rows by
 * id (ids grow with time), which bounds the rows scanned regardless of table
 * size; expired rows among them are deleted. Callers swallow errors.
 */
export async function pruneRateLimitLogs(db: D1Database, env: Env, nowSeconds: number): Promise<number> {
  const retention = Math.max(
    RATE_LIMIT_RETENTION_FLOOR_SECONDS,
    LONGEST_FIXED_WINDOW_SECONDS,
    windowSetting(env.PUBLIC_RATE_LIMIT_WINDOW_SECONDS, DEFAULT_PUBLIC_WINDOW),
    windowSetting(env.INTERNAL_RATE_LIMIT_WINDOW_SECONDS, DEFAULT_INTERNAL_WINDOW)
  );
  const cutoff = nowSeconds - retention;
  const result = await db
    .prepare(
      `DELETE FROM rate_limit_logs
       WHERE window_start < ?1
         AND id <= (SELECT MAX(id) FROM (SELECT id FROM rate_limit_logs ORDER BY id LIMIT ?2))`
    )
    .bind(cutoff, RATE_LIMIT_PRUNE_BATCH)
    .run();
  return result.meta?.changes ?? 0;
}
