'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { loadDailyBriefing, MAX_STORIES, MIN_FULL_BRIEFING, type DailyBriefingResult } from '../../lib/dailyBriefing';
import { plural } from '../../lib/utils';
import { BriefingStoryCard } from './BriefingStoryCard';
import { DailyBriefingEmpty, DailyBriefingError, DailyBriefingSkeleton } from './BriefingStates';

type State =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; result: DailyBriefingResult };

function todayLabel() {
  return new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
}

export function DailyBriefing() {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    loadDailyBriefing({ signal: controller.signal }).then(
      result => setState({ status: 'ready', result }),
      () => {
        if (!controller.signal.aborted) setState({ status: 'error' });
      },
    );
    return () => controller.abort();
  }, [attempt]);

  const retry = () => {
    setState({ status: 'loading' });
    setAttempt(a => a + 1);
  };

  const stories = (state.status === 'ready' ? state.result.stories : []).slice(0, MAX_STORIES);
  const [lead, ...rest] = stories;

  return (
    <section aria-labelledby="daily-briefing-heading" className="mb-16">
      <header className="mb-8 border-b-2 border-ink pb-5">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <p suppressHydrationWarning className="font-sans text-xs font-bold uppercase tracking-widest text-slate">
            {todayLabel()}
          </p>
          {stories.length > 0 && (
            <p className="font-mono text-xs font-semibold uppercase tracking-widest text-slate tabular-nums">
              {plural(stories.length, 'story', 'stories')}
            </p>
          )}
        </div>
        <h1
          id="daily-briefing-heading"
          className="font-serif text-3xl font-bold leading-[1.08] tracking-[-0.02em] text-ink sm:text-5xl"
        >
          Daily AI Briefing
        </h1>
        <p className="mt-2.5 max-w-2xl font-sans text-sm leading-relaxed text-slate sm:text-base">
          The most important AI and technology stories right now — what happened, why it matters, and what changed.
        </p>
      </header>

      {state.status === 'loading' && <DailyBriefingSkeleton />}
      {state.status === 'error' && <DailyBriefingError onRetry={retry} />}
      {state.status === 'ready' && stories.length === 0 && <DailyBriefingEmpty />}

      {lead && (
        <div className="space-y-8">
          {stories.length < MIN_FULL_BRIEFING && (
            <p
              role="note"
              className="rounded-md border border-divider border-l-2 border-l-accent bg-surface px-4 py-3 font-sans text-sm leading-relaxed text-slate"
            >
              Fewer stories are available today — only {stories.length === 1 ? 'one recent story has' : `${stories.length} recent stories have`} a
              completed summary so far.{' '}
              <Link href="/events" className="inline-flex min-h-[44px] items-center py-2 rounded font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                Browse all events
              </Link>
            </p>
          )}

          <BriefingStoryCard story={lead} lead position={1} />

          {rest.length > 0 && (
            <div className="space-y-5">
              <div className="flex items-center gap-3">
                <span className="font-sans text-[11px] font-bold uppercase tracking-widest text-slate whitespace-nowrap">
                  Further developments
                </span>
                <span className="h-px flex-1 bg-divider" aria-hidden="true" />
              </div>
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
                {rest.map((story, i) => (
                  <BriefingStoryCard key={story.hash} story={story} position={i + 2} />
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-4">
            <p className="font-sans text-xs text-muted">You&apos;re all caught up</p>
            <Link
              href="/events"
              className="inline-flex min-h-[44px] items-center gap-1.5 py-2 rounded font-sans text-xs font-bold uppercase tracking-widest text-slate hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              View all events <span aria-hidden="true">→</span>
            </Link>
          </div>
        </div>
      )}
    </section>
  );
}
