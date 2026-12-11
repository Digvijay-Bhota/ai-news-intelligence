/**
 * Counts D1 statements issued during one pipeline run.
 *
 * `runWithD1QueryCounter` opens a counting scope (AsyncLocalStorage). Inside
 * it, `countedD1(db)` returns a thin wrapper that adds 1 for every statement
 * executed (`first`, `all`, `run`, `raw`; each statement of a `batch`; one per
 * `exec`) and otherwise forwards everything unchanged. Outside a scope,
 * `countedD1` returns `db` itself, so request handling is untouched.
 *
 * Counting is in memory only: it issues no D1 query of its own, and a counting
 * failure is swallowed, never thrown into the query path.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export interface D1QueryCounter {
  queries: number;
  /** True once a counting scope actually ran; a count of an inactive scope is not meaningful. */
  active: boolean;
}

let store: AsyncLocalStorage<D1QueryCounter> | null = null;
try {
  store = new AsyncLocalStorage<D1QueryCounter>();
} catch {
  store = null;
}

export function createD1QueryCounter(): D1QueryCounter {
  return { queries: 0, active: false };
}

/** Runs `fn` with `counter` as the current counting scope (or plainly, if scopes are unavailable). */
export function runWithD1QueryCounter<T>(counter: D1QueryCounter, fn: () => Promise<T>): Promise<T> {
  if (!store) return fn();
  counter.active = true;
  return store.run(counter, fn);
}

function currentCounter(): D1QueryCounter | undefined {
  try {
    return store?.getStore();
  } catch {
    return undefined;
  }
}

function bump(counter: D1QueryCounter, n: number): void {
  try {
    counter.queries += n;
  } catch {
    // best-effort
  }
}

const EXECUTE_METHODS = new Set(['first', 'all', 'run', 'raw']);
const originalStatement = new WeakMap<object, D1PreparedStatement>();

function countedStatement(stmt: D1PreparedStatement, counter: D1QueryCounter): D1PreparedStatement {
  const wrapper = new Proxy(stmt, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop === 'bind') {
        return (...args: unknown[]) => countedStatement((value as Function).apply(target, args), counter);
      }
      if (typeof prop === 'string' && EXECUTE_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          bump(counter, 1);
          return (value as Function).apply(target, args);
        };
      }
      return (value as Function).bind(target);
    },
  });
  originalStatement.set(wrapper, stmt);
  return wrapper;
}

/** `db` wrapped for counting when a counting scope is active; otherwise `db` itself. */
export function countedD1(db: D1Database): D1Database {
  const counter = currentCounter();
  if (!counter || !db) return db;
  try {
    return new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        if (prop === 'prepare') {
          return (sql: string) => countedStatement((value as Function).call(target, sql), counter);
        }
        if (prop === 'batch') {
          return (statements: D1PreparedStatement[]) => {
            bump(counter, Array.isArray(statements) ? statements.length : 0);
            const originals = Array.isArray(statements)
              ? statements.map((s) => originalStatement.get(s as object) ?? s)
              : statements;
            return (value as Function).call(target, originals);
          };
        }
        if (prop === 'exec') {
          return (...args: unknown[]) => {
            bump(counter, 1);
            return (value as Function).apply(target, args);
          };
        }
        return (value as Function).bind(target);
      },
    });
  } catch {
    return db;
  }
}
