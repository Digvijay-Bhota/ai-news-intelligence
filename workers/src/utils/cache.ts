/**
 * Caching Utilities
 *
 * KV-backed caching with TTL support.
 */

import type { Env } from '../types';

const DEFAULT_TTL_SECONDS = 300; // 5 minutes

/**
 * Generate a cache key from request parameters.
 */
export function generateCacheKey(
  prefix: string,
  params: Record<string, string | number | boolean | undefined>
): string {
  const sorted = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return `${prefix}:${sorted}`;
}

/**
 * Get a cached value.
 */
export async function getCache<T>(
  key: string,
  env: Env
): Promise<T | null> {
  try {
    const cached = await env.CACHE.get(key);
    if (!cached) return null;
    return JSON.parse(cached) as T;
  } catch {
    return null;
  }
}

/**
 * Set a cached value with optional TTL.
 */
export async function setCache<T>(
  key: string,
  value: T,
  env: Env,
  ttlSeconds: number = DEFAULT_TTL_SECONDS
): Promise<void> {
  await env.CACHE.put(key, JSON.stringify(value), {
    expirationTtl: ttlSeconds,
  });
}

/**
 * Delete a cached value.
 */
export async function deleteCache(key: string, env: Env): Promise<void> {
  await env.CACHE.delete(key);
}

// Isolate-local: a hit daily put limit fails every write, so only the first failure is logged.
let kvPutFailureLogged = false;

/** Test hook: lets the next failed best-effort put log again. */
export function resetKvPutFailureLog(): void {
  kvPutFailureLogged = false;
}

function logKvPutFailureOnce(key: string, err: unknown): void {
  if (kvPutFailureLogged) return;
  kvPutFailureLogged = true;
  try {
    console.warn(
      JSON.stringify({
        event: 'kv_put_failed_fail_open',
        // Prefix only: the rest of a key can hold a visitor's search text.
        cache: key.split(':')[0],
        error: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
      })
    );
  } catch {
    // logging must never affect a request
  }
}

/**
 * A cache write that never fails the caller: KV errors (the free plan's daily put limit, an
 * outage) are swallowed and logged once per isolate. Returns whether the value was stored.
 * `setCache` itself still throws, for callers that count failures (the hourly precompute).
 */
export async function setCacheBestEffort<T>(
  key: string,
  value: T,
  env: Env,
  ttlSeconds: number = DEFAULT_TTL_SECONDS
): Promise<boolean> {
  try {
    await setCache(key, value, env, ttlSeconds);
    return true;
  } catch (err) {
    logKvPutFailureOnce(key, err);
    return false;
  }
}

/**
 * Cache wrapper for request handlers. A KV failure never fails the request: a failed read is a
 * miss (getCache swallows it) and a failed write is dropped, so the fetcher's data is served
 * uncached. A stored value is returned without any write. A null or undefined result is not
 * stored: getCache reads a stored null as a miss, so it could never be served and would cost
 * one KV write per request.
 */
export async function withCache<T>(
  key: string,
  fetcher: () => Promise<T>,
  env: Env,
  ttlSeconds: number = DEFAULT_TTL_SECONDS
): Promise<T> {
  const cached = await getCache<T>(key, env);
  if (cached !== null) {
    return cached;
  }
  const result = await fetcher();
  if (result !== null && result !== undefined) {
    await setCacheBestEffort(key, result, env, ttlSeconds);
  }
  return result;
}
