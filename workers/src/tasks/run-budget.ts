/**
 * Per-run subrequest budget for the scheduled pipeline.
 *
 * Workers Free allows 50 external subrequests (fetch) per invocation and
 * 1,000 subrequests to Cloudflare services (D1, KV) per invocation
 * (https://developers.cloudflare.com/workers/platform/limits/#subrequests).
 * The D1 limits page lists 50 queries per invocation on Free; production runs
 * that issue far more than 50 statements complete, which matches the 1,000
 * internal-services figure, so that is the limit budgeted here.
 * Exceeding either makes further calls throw, so a run must stop starting new
 * work before it gets there.
 *
 * `runWithRunBudget` opens a budget scope (AsyncLocalStorage) for one pipeline
 * run. Inside it:
 * - `noteExternalSubrequest()` is called immediately before every outbound
 *   fetch (feed requests and Gemini requests are the only ones the pipeline
 *   makes);
 * - `externalRemaining()` says how many external subrequests the run may
 *   still start; work units check it before they begin, against their own
 *   worst case, so the budget is never exceeded;
 * - `countedKv(kv)` wraps the KV binding so its operations are counted.
 *
 * Outside a scope (HTTP request handling) nothing is counted and
 * `externalRemaining()` is Infinity, so request handling is unchanged.
 * Counting is in memory only and never throws into the caller.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** Workers Free: external subrequests per invocation. */
export const EXTERNAL_SUBREQUEST_LIMIT = 50;
/**
 * What a run may use of EXTERNAL_SUBREQUEST_LIMIT. The 10 left over cover
 * redirects the run cannot see and keep a clear margin.
 */
export const EXTERNAL_SUBREQUEST_BUDGET = 40;

/** Workers Free: subrequests to Cloudflare services (D1 statements, KV operations) per invocation. */
export const INTERNAL_SUBREQUEST_LIMIT = 1_000;
/**
 * What a run may use of INTERNAL_SUBREQUEST_LIMIT. D1 statements are counted
 * one per statement, also inside a batch (an overcount: Cloudflare counts a
 * batch once), so the real use is at most what is counted.
 */
export const INTERNAL_SUBREQUEST_BUDGET = 600;

export interface RunBudget {
  /** External subrequests (fetch) started in this run. */
  external: number;
  /** KV operations in this run (they count toward the 1,000 internal subrequests, with D1). */
  kv: number;
  /** The external budget for this run. */
  budget: number;
  /** True once a scope actually ran; counts of an inactive budget are not meaningful. */
  active: boolean;
}

let store: AsyncLocalStorage<RunBudget> | null = null;
try {
  store = new AsyncLocalStorage<RunBudget>();
} catch {
  store = null;
}

export function createRunBudget(budget: number = EXTERNAL_SUBREQUEST_BUDGET): RunBudget {
  return { external: 0, kv: 0, budget, active: false };
}

/** Runs `fn` with `budget` as the current run budget (or plainly, if scopes are unavailable). */
export function runWithRunBudget<T>(budget: RunBudget, fn: () => Promise<T>): Promise<T> {
  if (!store) return fn();
  budget.active = true;
  return store.run(budget, fn);
}

function current(): RunBudget | undefined {
  try {
    return store?.getStore();
  } catch {
    return undefined;
  }
}

/** Records `n` external subrequests (call immediately before each fetch). */
export function noteExternalSubrequest(n = 1): void {
  const b = current();
  if (!b) return;
  try {
    b.external += n;
  } catch {
    // best-effort
  }
}

/** External subrequests the current run may still start; Infinity outside a run. */
export function externalRemaining(): number {
  const b = current();
  if (!b) return Infinity;
  return Math.max(0, b.budget - b.external);
}

const KV_METHODS = new Set(['get', 'getWithMetadata', 'put', 'delete', 'list']);

/** `kv` with its operations counted while a run budget scope is active. */
export function countedKv<T extends object | undefined>(kv: T): T {
  if (!kv || typeof kv !== 'object') return kv;
  return new Proxy(kv, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (typeof prop === 'string' && KV_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          const b = current();
          if (b) {
            try {
              b.kv++;
            } catch {
              // best-effort
            }
          }
          return (value as Function).apply(target, args);
        };
      }
      return (value as Function).bind(target);
    },
  }) as T;
}
