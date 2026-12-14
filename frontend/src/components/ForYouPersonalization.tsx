'use client';

import React from 'react';
import { EventCard } from './EventCard';
import type { PersonalizedFeedItem } from '../types';
import type { RankedEntry, SignalKind } from '../lib/foryouRanking';

const BUTTON_CLASS =
  'inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-border bg-surface px-3 font-sans text-xs font-semibold text-charcoal hover:bg-surface-subtle hover:text-ink transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/**
 * The one-line explanation above the feed, plus the visible Reset button.
 * Cold start (no taps yet) says the standard ranking is showing.
 */
export function PersonalizationBar({ cold, onReset }: { cold: boolean; onReset: () => void }) {
  return (
    <div className="mb-8 flex flex-col gap-3 border border-border bg-surface p-4 sm:flex-row sm:items-center sm:justify-between">
      <p className="font-sans text-sm text-charcoal">
        {cold
          ? 'Showing the standard ranking until you open, save or hide a story; what you do stays in this browser.'
          : 'Ranked by what you open, save and hide in this browser, with about one story in five from outside your usual topics.'}
      </p>
      <button type="button" onClick={onReset} className={`${BUTTON_CLASS} shrink-0`}>
        Reset personalization
      </button>
    </div>
  );
}

interface ForYouStoryProps {
  entry: RankedEntry<PersonalizedFeedItem>;
  saved: boolean;
  compact?: boolean;
  lead?: boolean;
  /** Tells the backend the story was opened (existing read-event call). */
  onMarkRead: (eventHash: string, eventId?: number) => void;
  onSignal: (kind: SignalKind, item: PersonalizedFeedItem) => void;
}

/** One ranked story: why it is here, the card, and Save / Hide controls. */
export function ForYouStory({ entry, saved, compact = false, lead = false, onMarkRead, onSignal }: ForYouStoryProps) {
  const { item, label } = entry;
  return (
    <div>
      {label && (
        <p className="mb-2 font-sans text-[11px] font-bold uppercase tracking-widest text-accent" data-testid="foryou-reason">
          {label}
        </p>
      )}
      <EventCard
        event={item}
        rankReasons={item.rank_reasons}
        briefVersion={item.brief_version}
        score={item.score}
        sinceLastSeen={item.since_last_seen}
        onMarkRead={(hash, id) => {
          onMarkRead(hash, id);
          onSignal('open', item);
        }}
        compact={compact}
        lead={lead}
      />
      <div className="mt-1 flex items-center gap-2">
        {/* The accessible name starts with the visible word, so it says which story. */}
        <button
          type="button"
          aria-pressed={saved}
          aria-label={`${saved ? 'Saved' : 'Save'} story: ${item.title}`}
          onClick={() => onSignal(saved ? 'unsave' : 'save', item)}
          className={BUTTON_CLASS}
        >
          {saved ? 'Saved' : 'Save'}
        </button>
        <button
          type="button"
          aria-label={`Hide story: ${item.title}`}
          onClick={() => onSignal('hide', item)}
          className={BUTTON_CLASS}
        >
          Hide
        </button>
      </div>
    </div>
  );
}
