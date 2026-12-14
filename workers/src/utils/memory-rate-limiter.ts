/**
 * Best-effort in-memory rate limiter for read-only GET routes (public and per-user).
 *
 * Zero D1 and zero KV operations per request. State lives in the memory of one
 * Worker isolate, so limits are PER ISOLATE, not global:
 *  - Cloudflare may run many isolates at once (one client can reach several),
 *    so the effective limit across the fleet can be a multiple of the configured
 *    maximum.
 *  - State is lost whenever an isolate is recycled.
 * This is acceptable for read-only routes. Routes that write
 * (POST/PUT/PATCH/DELETE, internal APIs) keep the D1-backed limiter in
 * rate-limiter.ts, whose limits are exact and global.
 *
 * Algorithm: sliding-window counter. Each key stores the request count of the
 * current fixed window and of the previous one; the request rate at time t is
 * estimated as previous * (1 - elapsed/window) + current. This slides smoothly
 * (no burst of 2x at a window boundary) and needs O(1) memory per key.
 *
 * Memory is bounded: at most MEMORY_RATE_LIMIT_MAX_KEYS keys. When the bound is
 * hit the oldest key (least recently seen, since a key is moved to the newest
 * position on every request) is evicted. Rejected requests are not counted, so
 * a flood does not grow any state.
 *
 * Key space: callers key by `<client IP>|<route template>` (see checkPublicReadRateLimit).
 * The template is a literal in router.ts, never taken from the URL, so one client IP
 * holds at most one key per limited route and cannot fill the map alone; filling it
 * takes about MAX_KEYS / (number of limited routes) distinct IPs.
 */

export const MEMORY_RATE_LIMIT_MAX_KEYS = 5000;

interface Entry {
  /** Start (ms) of the window `count` belongs to. */
  windowStart: number;
  count: number;
  /** Count of the window immediately before `windowStart`. */
  prevCount: number;
}

export interface MemoryRateLimitResult {
  allowed: boolean;
  /** Requests left in the current estimate, never negative. */
  remaining: number;
  /** Unix seconds at which the current fixed window ends. */
  resetAt: number;
  limit: number;
  /** Seconds until the window ends (use as Retry-After when not allowed). */
  retryAfter: number;
}

export class MemoryRateLimiter {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly maxKeys: number = MEMORY_RATE_LIMIT_MAX_KEYS) {}

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  check(
    key: string,
    windowSeconds: number,
    maxRequests: number,
    nowMs: number = Date.now()
  ): MemoryRateLimitResult {
    const windowMs = windowSeconds * 1000;
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;
    const resetAtMs = windowStart + windowMs;

    const stored = this.entries.get(key);
    let count = 0;
    let prevCount = 0;
    if (stored) {
      if (stored.windowStart === windowStart) {
        count = stored.count;
        prevCount = stored.prevCount;
      } else if (stored.windowStart === windowStart - windowMs) {
        prevCount = stored.count;
      }
    }

    const previousWeight = 1 - (nowMs - windowStart) / windowMs;
    const estimate = prevCount * previousWeight + count;
    const allowed = estimate + 1 <= maxRequests;
    if (allowed) count += 1;

    // Re-insert so Map order is least -> most recently seen; the first key is the oldest.
    this.entries.delete(key);
    this.entries.set(key, { windowStart, count, prevCount });
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }

    return {
      allowed,
      remaining: Math.max(0, Math.floor(maxRequests - (prevCount * previousWeight + count))),
      resetAt: Math.floor(resetAtMs / 1000),
      limit: maxRequests,
      retryAfter: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
    };
  }
}

/** Shared limiter for read-only GET routes (one per isolate). */
export const publicReadLimiter = new MemoryRateLimiter();
