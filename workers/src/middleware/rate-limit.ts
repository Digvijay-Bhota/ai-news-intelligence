/**
 * Rate Limit Middleware — Phase 0 (Canonical)
 */

import type { Env } from '../types';
import { checkPublicRateLimit, checkPublicReadRateLimit, checkInternalRateLimit, checkClientRateLimit } from '../utils/rate-limiter';

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  resetAt: number;
}

export async function applyPublicRateLimit(
  request: Request,
  endpoint: string,
  env: Env
): Promise<RateLimitInfo> {
  const result = await checkPublicRateLimit(request, endpoint, env);
  return { limit: result.limit, remaining: result.remaining, resetAt: result.resetAt };
}

/**
 * Public limit for read-only GET routes (public and per-user). In-memory, per isolate, no D1/KV.
 * Writes must use applyPublicRateLimit / applyClientRateLimit (D1-backed).
 */
export function applyPublicReadRateLimit(
  request: Request,
  endpoint: string,
  env: Env,
  maxRequests?: number
): RateLimitInfo {
  const result = checkPublicReadRateLimit(request, endpoint, env, maxRequests);
  return { limit: result.limit, remaining: result.remaining, resetAt: result.resetAt };
}

/** Per-client limit with its own window and maximum (e.g. 3 per hour). */
export async function applyClientRateLimit(
  request: Request,
  endpoint: string,
  windowSeconds: number,
  maxRequests: number,
  env: Env
): Promise<RateLimitInfo> {
  const result = await checkClientRateLimit(request, endpoint, windowSeconds, maxRequests, env);
  return { limit: result.limit, remaining: result.remaining, resetAt: result.resetAt };
}

export async function applyInternalRateLimit(
  tokenId: string,
  endpoint: string,
  env: Env
): Promise<RateLimitInfo> {
  const result = await checkInternalRateLimit(tokenId, endpoint, env);
  return { limit: result.limit, remaining: result.remaining, resetAt: result.resetAt };
}

export function rateLimitHeaders(info: RateLimitInfo): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(info.limit),
    'X-RateLimit-Remaining': String(info.remaining),
    'X-RateLimit-Reset': String(info.resetAt),
  };
}
