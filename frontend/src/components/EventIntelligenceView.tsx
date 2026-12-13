'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  clearEventIntelligenceCache,
  EventIntelligenceRateLimitError,
  loadEventIntelligence,
  type EventIntelligenceResult,
} from '../lib/eventIntelligence';
import { EventIntelligenceCard } from './EventIntelligenceCard';
import { SINGLE_SOURCE_LABEL } from '../lib/storyMedia';

type FilterMode = 'all' | 'multi-source' | 'analyzed';

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string; isRateLimit: boolean }
  | { status: 'ready'; result: EventIntelligenceResult };

function IntelligenceSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      className="animate-pulse space-y-5"
    >
      <span className="sr-only">Loading event intelligence…</span>
      <div aria-hidden="true" className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[1, 2, 3, 4].map(i => (
          <div key={i} className="h-16 rounded-lg border border-divider bg-surface p-3">
            <div className="h-3 w-20 rounded bg-skeleton mb-2" />
            <div className="h-5 w-10 rounded bg-skeleton" />
          </div>
        ))}
      </div>
      <div aria-hidden="true" className="space-y-4">
        {[1, 2, 3, 4].map(i => (
          <div key={i} className="rounded-lg border border-border bg-surface p-5 space-y-3">
            <div className="flex flex-wrap gap-2">
              <div className="h-5 w-20 rounded bg-skeleton" />
              <div className="h-5 w-32 rounded bg-skeleton" />
            </div>
            <div className="h-6 w-3/4 rounded bg-skeleton" />
            <div className="h-4 w-full rounded bg-skeleton" />
            <div className="h-14 w-full rounded bg-surface-subtle border border-divider" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function EventIntelligenceView() {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [refreshCounter, setRefreshCounter] = useState(0);
  const bypassCacheRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const bypassCache = bypassCacheRef.current;
    bypassCacheRef.current = false;

    loadEventIntelligence({
      signal: controller.signal,
      bypassCache,
    }).then(
      result => {
        if (!controller.signal.aborted) {
          setState({ status: 'ready', result });
        }
      },
      err => {
        if (controller.signal.aborted) return;
        const isRateLimit = err instanceof EventIntelligenceRateLimitError;
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Unable to load event intelligence right now.';
        setState({ status: 'error', message, isRateLimit });
      }
    );

    return () => controller.abort();
  }, [refreshCounter]);

  const handleRetry = useCallback(() => {
    setState({ status: 'loading' });
    setRefreshCounter(c => c + 1);
  }, []);

  const handleRefresh = useCallback(() => {
    clearEventIntelligenceCache();
    bypassCacheRef.current = true;
    setState({ status: 'loading' });
    setRefreshCounter(c => c + 1);
  }, []);

  const items = useMemo(
    () => (state.status === 'ready' ? state.result.items : []),
    [state]
  );

  const multiSourceCount = useMemo(
    () => items.filter(i => i.coverageTier === 'multi-source').length,
    [items]
  );
  const singleSourceCount = useMemo(
    () => items.filter(i => i.coverageTier === 'single-source').length,
    [items]
  );
  const analyzedCount = useMemo(
    () => items.filter(i => i.briefSnippet !== null || i.agreement.state !== 'none').length,
    [items]
  );

  const visibleItems = useMemo(() => {
    if (filterMode === 'multi-source') {
      return items.filter(i => i.coverageTier === 'multi-source');
    }
    if (filterMode === 'analyzed') {
      return items.filter(i => i.briefSnippet !== null || i.agreement.state !== 'none');
    }
    return items;
  }, [items, filterMode]);

  return (
    <div className="max-w-5xl mx-auto">
      <header className="mb-8 border-b-2 border-ink pb-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <p className="font-sans text-xs font-bold uppercase tracking-widest text-accent">
            Cross-Source Event Intelligence
          </p>
          {state.status === 'ready' && (
            <div className="flex items-center gap-3 font-sans text-xs text-slate">
              {state.result.fromCache && <span>Cached (5m)</span>}
              <button
                type="button"
                onClick={handleRefresh}
                className="rounded border border-border bg-surface px-2.5 py-1 font-semibold text-charcoal hover:border-ink hover:text-ink transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                Refresh
              </button>
            </div>
          )}
        </div>

        <h1 className="font-serif text-3xl sm:text-5xl font-bold leading-[1.08] tracking-[-0.02em] text-ink">
          Event Intelligence
        </h1>
        <p className="mt-2.5 max-w-3xl font-sans text-sm sm:text-base leading-relaxed text-slate">
          Ranked active stories ordered by recency and independent source coverage. Multi-source
          events highlight corroborated briefs and where reporting agrees or differs; single-source
          events stay clearly marked as uncorroborated.
        </p>
      </header>

      {state.status === 'loading' && <IntelligenceSkeleton />}

      {state.status === 'error' && (
        <div
          role="alert"
          className="rounded-lg border border-breaking-border border-l-4 bg-breaking-soft p-6 sm:p-8"
        >
          <h2 className="font-serif text-xl font-bold text-ink mb-2">
            {state.isRateLimit
              ? 'Rate limit reached for event intelligence'
              : 'Could not load event intelligence'}
          </h2>
          <p className="font-sans text-sm text-charcoal mb-5">{state.message}</p>
          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={handleRetry}
              className="rounded-md bg-ink px-4 py-2 font-sans text-sm font-semibold text-paper hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-paper"
            >
              Try again
            </button>
            <Link
              href="/events"
              className="rounded font-sans text-sm font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              Browse raw events list
            </Link>
          </div>
        </div>
      )}

      {state.status === 'ready' && (
        <div className="space-y-6">
          {/* Summary KPI strip */}
          <section aria-label="Coverage overview">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-sans">
              <div className="rounded-lg border border-border bg-surface p-3.5">
                <div className="text-[11px] font-bold uppercase tracking-wider text-developing">
                  Developing
                </div>
                <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-ink">
                  {state.result.summary?.developing ??
                    items.filter(i => i.freshness === 'developing').length}
                </div>
              </div>
              <div className="rounded-lg border border-border bg-surface p-3.5">
                <div className="text-[11px] font-bold uppercase tracking-wider text-accent">
                  Active
                </div>
                <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-ink">
                  {state.result.summary?.active ??
                    items.filter(i => i.freshness === 'active').length}
                </div>
              </div>
              <div className="rounded-lg border border-positive-border bg-positive-soft p-3.5">
                <div className="text-[11px] font-bold uppercase tracking-wider text-positive">
                  Multi-source
                </div>
                <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-ink">
                  {multiSourceCount}
                </div>
              </div>
              <div className="rounded-lg border border-dashed border-border bg-paper p-3.5">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate">
                  {SINGLE_SOURCE_LABEL}
                </div>
                <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-charcoal">
                  {singleSourceCount}
                </div>
              </div>
            </div>
          </section>

          {/* Rate-limit partial enrichment notice */}
          {state.result.rateLimited && (
            <div
              role="status"
              className="rounded-md border border-developing-border bg-developing-soft px-4 py-3 font-sans text-sm text-ink"
            >
              Detail lookups were capped to stay within API rate limits. Ranked event summaries and
              source counts remain available below.
            </div>
          )}

          {/* Client-side lens filter */}
          {items.length > 0 && (
            <div
              role="group"
              aria-label="Filter ranked events"
              className="flex flex-wrap items-center gap-2"
            >
              {(
                [
                  { id: 'all', label: `All ranked (${items.length})` },
                  { id: 'multi-source', label: `Multi-source (${multiSourceCount})` },
                  { id: 'analyzed', label: `With brief or claims (${analyzedCount})` },
                ] as const
              ).map(tab => {
                const active = filterMode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilterMode(tab.id)}
                    className={`rounded-md border px-3 py-1.5 font-sans text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      active
                        ? 'border-accent-border bg-accent-soft text-accent'
                        : 'border-border bg-surface text-charcoal hover:bg-surface-subtle'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          )}

          {/* Ranked list */}
          <section aria-labelledby="ranked-events-heading">
            <h2 id="ranked-events-heading" className="sr-only">
              Ranked active events
            </h2>

            {items.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border bg-surface px-6 py-12 text-center">
                <h3 className="font-serif text-xl font-bold text-ink mb-2">
                  No active events right now
                </h3>
                <p className="mx-auto max-w-md font-sans text-sm text-slate mb-5">
                  Event intelligence appears here once recent articles are clustered into active
                  events. Check the chronological feed in the meantime.
                </p>
                <Link
                  href="/"
                  className="inline-block rounded-md border border-border bg-surface px-4 py-2 font-sans text-sm font-semibold text-ink hover:bg-surface-subtle transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  Return to front page
                </Link>
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border bg-surface px-6 py-10 text-center">
                <h3 className="font-serif text-lg font-bold text-ink mb-2">
                  No events match this filter
                </h3>
                <p className="font-sans text-sm text-slate mb-4">
                  Try viewing all ranked active events to see single-source stories too.
                </p>
                <button
                  type="button"
                  onClick={() => setFilterMode('all')}
                  className="rounded-md border border-accent-border bg-accent-soft px-4 py-2 font-sans text-xs font-bold uppercase tracking-wider text-accent hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  Show all ranked events
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                {visibleItems.map((item, idx) => (
                  <EventIntelligenceCard key={item.hash} item={item} rank={idx + 1} />
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
