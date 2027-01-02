'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { ForYouStory, PersonalizationBar } from '../../components/ForYouPersonalization';
import type { PersonalizedFeedItem } from '../../types';
import { emptyProfile, isColdStart, rankForYou, recordSignal, type ForYouProfile, type RankedEntry, type SignalKind } from '../../lib/foryouRanking';
import { clearProfile, loadProfile, saveProfile } from '../../lib/foryouProfile';
import { SectionLabel, Divider } from '../../components/Foundations';
import Link from '../../components/Link';

interface FeedData {
  items: PersonalizedFeedItem[];
  meta: {
    total: number;
    limit: number;
    offset: number;
    user_has_follows: boolean;
    fallback_applied: boolean;
    acknowledged_through?: number;
    unread_event_count?: number;
    updated_event_count?: number;
    all_caught_up?: boolean;
  };
}

function SkeletonCard({ lead = false }: { lead?: boolean }) {
  return (
    <div>
      <div
        className={`flex flex-col overflow-hidden rounded-2xl border border-divider bg-surface shadow-sm ${
          lead ? 'lg:flex-row' : ''
        }`}
      >
        <div
          className={`bg-skeleton shrink-0 ${
            lead ? 'aspect-video w-full lg:aspect-auto lg:w-[46%] lg:min-h-[340px]' : 'aspect-video w-full'
          }`}
        />
        <div className="flex flex-1 flex-col gap-3 p-5 sm:p-6">
          <div className="h-4 bg-skeleton rounded w-28" />
          <div className="h-6 bg-skeleton rounded w-4/5" />
          <div className="h-6 bg-skeleton rounded w-3/5" />
          <div className="space-y-2 pt-1">
            <div className="h-4 bg-skeleton rounded w-full" />
            <div className="h-4 bg-skeleton rounded w-11/12" />
            <div className="h-4 bg-skeleton rounded w-3/4" />
          </div>
          <div className="mt-auto pt-3 flex items-center gap-3 border-t border-divider">
            <div className="h-11 bg-skeleton rounded w-36" />
          </div>
        </div>
      </div>
      <div className="mt-1 flex items-center gap-2">
        <div className="h-11 w-14 bg-skeleton rounded-md" />
        <div className="h-11 w-14 bg-skeleton rounded-md" />
      </div>
    </div>
  );
}

function SkeletonCompactRow() {
  return (
    <div className="py-3 first:pt-0">
      <div className="px-3 py-3 space-y-2">
        <div className="h-4 bg-skeleton rounded w-full" />
        <div className="h-4 bg-skeleton rounded w-3/4" />
        <div className="h-5 bg-skeleton rounded w-36 pt-1" />
      </div>
      <div className="mt-1 flex items-center gap-2">
        <div className="h-11 w-14 bg-skeleton rounded-md" />
        <div className="h-11 w-14 bg-skeleton rounded-md" />
      </div>
    </div>
  );
}

function ForYouSkeleton() {
  return (
    <div
      key="foryou-skeleton"
      aria-busy="true"
      aria-label="Loading your feed"
      className="max-w-6xl mx-auto min-h-screen animate-pulse"
    >
      <div className="mb-8 h-14 border border-divider bg-skeleton rounded" />
      <div className="mb-8 h-[78px] border border-divider bg-skeleton rounded" />
      <div className="mb-8 h-4 bg-skeleton rounded w-44" />

      {/* Matches desktop 2/3 lead + 1/3 sidebar and "More Intelligence" grid so footer stays below viewport */}
      <div className="hidden lg:grid lg:grid-cols-3 lg:gap-10 mb-12">
        <div className="col-span-2">
          <SkeletonCard lead />
        </div>
        <div className="col-span-1 flex flex-col border-l border-divider pl-6">
          <div className="h-4 bg-skeleton rounded w-36 mb-4" />
          <div className="flex flex-col divide-y divide-divider">
            {[1, 2, 3, 4, 5].map(i => (
              <SkeletonCompactRow key={i} />
            ))}
          </div>
        </div>
      </div>

      <div className="hidden lg:block" data-testid="foryou-skeleton-grid">
        <Divider className="mb-8" />
        <div className="h-4 bg-skeleton rounded w-36 mb-6" />
        <div className="grid grid-cols-2 xl:grid-cols-3 gap-6">
          {Array.from({ length: 14 }, (_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      </div>

      {/* Matches mobile/tablet single-column stack */}
      <div className="lg:hidden flex flex-col divide-y divide-divider" data-testid="foryou-skeleton-mobile">
        <div className="pb-6">
          <SkeletonCard lead />
        </div>
        {Array.from({ length: 19 }, (_, i) => (
          <div key={i} className="py-6">
            <SkeletonCard />
          </div>
        ))}
      </div>
    </div>
  );
}

export default function ForYouPage() {
  const [feedData, setFeedData] = useState<FeedData | null>(null);
  const [catchUpItems, setCatchUpItems] = useState<PersonalizedFeedItem[] | null>(null);
  const [activeTab, setActiveTab] = useState<'feed' | 'catch-up'>('feed');
  const [loading, setLoading] = useState(true);
  const [markingCaughtUp, setMarkingCaughtUp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The stored profile is read once per visit. `ranking` is the snapshot the feed is ordered
  // by, so a tap never reshuffles the list under the reader; `profile` is the live profile that
  // is saved, and its hidden stories leave the list at once. Reset replaces both.
  const [ranking, setRanking] = useState(() => ({ profile: loadProfile(), now: Date.now() }));
  const [profile, setProfile] = useState<ForYouProfile>(ranking.profile);

  useEffect(() => {
    async function loadFeed() {
      try {
        const [feedRes, slsRes] = await Promise.all([
          fetch('/api/feed/for-you?limit=20'),
          fetch('/api/feed/since-last-seen?limit=20'),
        ]);
        if (!feedRes.ok) throw new Error(`Feed error (${feedRes.status})`);
        const feedJson = await feedRes.json();
        setFeedData(feedJson.data);
        if (slsRes.ok) {
          const slsJson = await slsRes.json();
          const items: PersonalizedFeedItem[] = slsJson.data?.items ?? [];
          setCatchUpItems(items.length > 0 ? items : null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load feed.');
      } finally {
        setLoading(false);
      }
    }
    loadFeed();
  }, []);

  const handleMarkRead = useCallback(async (_eventHash: string, eventId?: number) => {
    if (!eventId) return;
    try {
      await fetch('/api/feed/read-event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event_id: eventId }),
      });
    } catch { /* silent */ }
  }, []);

  const handleSignal = (kind: SignalKind, item: PersonalizedFeedItem) => {
    const next = recordSignal(profile, kind, item, Date.now());
    saveProfile(next);
    setProfile(next);
  };

  const handleReset = () => {
    clearProfile();
    const fresh = emptyProfile();
    setProfile(fresh);
    setRanking({ profile: fresh, now: Date.now() });
    setActiveTab('feed');
  };

  const rankedFeed = useMemo(
    () => rankForYou(feedData?.items ?? [], { ...ranking.profile, hidden: profile.hidden }, ranking.now),
    [feedData, ranking, profile.hidden],
  );

  const handleMarkCaughtUp = async () => {
    setMarkingCaughtUp(true);
    try {
      await fetch('/api/feed/ack-seen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      setCatchUpItems(null);
      setActiveTab('feed');
      setFeedData(prev => prev ? { ...prev, meta: { ...prev.meta, all_caught_up: true, unread_event_count: 0, updated_event_count: 0 } } : prev);
    } finally {
      setMarkingCaughtUp(false);
    }
  };

  if (loading) return <ForYouSkeleton />;

  if (error) {
    return (
      <div className="max-w-6xl mx-auto py-8">
        <p className="font-sans text-sm text-breaking">{error}</p>
      </div>
    );
  }

  const meta = feedData?.meta;
  const hasFollows = meta?.user_has_follows ?? false;
  const isFallback = meta?.fallback_applied ?? false;
  const unreadCount = meta?.unread_event_count ?? 0;
  const updatedCount = meta?.updated_event_count ?? 0;
  const allCaughtUp = meta?.all_caught_up ?? true;
  const totalChanged = unreadCount + updatedCount;

  const hidden = new Set(profile.hidden);
  const saved = new Set(profile.saved);
  const catchUpEntries: RankedEntry<PersonalizedFeedItem>[] = (catchUpItems ?? [])
    .filter(item => !hidden.has(item.hash))
    .map(item => ({ item, label: null, exploratory: false }));
  const hasCatchUpUpdates = catchUpEntries.length > 0;
  const showCatchUpBanner = (!allCaughtUp && totalChanged > 0) || hasCatchUpUpdates;
  const showingCatchUp = activeTab === 'catch-up' && hasCatchUpUpdates;
  const displayEntries = showingCatchUp ? catchUpEntries : rankedFeed;
  const [lead, ...rest] = displayEntries;
  const story = (entry: RankedEntry<PersonalizedFeedItem>, extra: { compact?: boolean; lead?: boolean } = {}) => (
    <ForYouStory
      entry={entry}
      saved={saved.has(entry.item.hash)}
      onMarkRead={handleMarkRead}
      onSignal={handleSignal}
      {...extra}
    />
  );

  return (
    <div key="foryou-content" className="max-w-6xl mx-auto">

      {/* ── Since-Last-Seen Banner ───────────────────────────────── */}
      {showCatchUpBanner && (
        <div className="mb-10 border border-accent-border border-l-4 border-l-accent bg-accent-soft p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="font-sans text-[11px] font-bold tracking-widest uppercase text-accent mb-1">
              Since Your Last Visit
            </div>
            <p className="font-sans text-sm text-charcoal">
              {unreadCount > 0 && <span className="font-bold">{unreadCount} new {unreadCount === 1 ? 'story' : 'stories'}</span>}
              {unreadCount > 0 && updatedCount > 0 && ' and '}
              {updatedCount > 0 && <span className="font-bold">{updatedCount} updated {updatedCount === 1 ? 'story' : 'stories'}</span>}
              {totalChanged > 0
                ? ' since you were last here.'
                : `${catchUpEntries.length} ${catchUpEntries.length === 1 ? 'update' : 'updates'} since you were last here.`}
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {hasCatchUpUpdates && (
              <button
                type="button"
                onClick={() => setActiveTab(showingCatchUp ? 'feed' : 'catch-up')}
                className="font-sans text-xs font-bold text-accent bg-surface border border-accent-border px-3 py-1.5 hover:bg-accent-soft transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {showingCatchUp ? 'Full Feed' : `View ${catchUpEntries.length} Updates`}
              </button>
            )}
            <button
              type="button"
              onClick={handleMarkCaughtUp}
              disabled={markingCaughtUp}
              className="font-sans text-xs font-bold text-on-solid bg-accent-solid border border-accent-border px-3 py-1.5 hover:bg-accent-solid-hover transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {markingCaughtUp ? 'Marking…' : 'Mark Caught Up'}
            </button>
          </div>
        </div>
      )}

      {!showCatchUpBanner && allCaughtUp && (
        <div className="mb-8 flex items-center gap-3 border border-positive-border border-l-4 border-l-positive p-4 bg-positive-soft">
          <div className="w-5 h-5 rounded-full border-2 border-positive flex items-center justify-center text-xs text-positive font-bold">✓</div>
          <p className="font-sans text-sm text-charcoal">
            <span className="font-bold">All caught up.</span> You are up to date with all recent developments.
          </p>
        </div>
      )}

      {/* ── No-follows cold-start prompt ─────────────────────────── */}
      {!hasFollows && (
        <div className="mb-10 p-5 border border-border bg-surface flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="font-sans text-[11px] font-bold tracking-widest uppercase text-accent mb-1">
              Personalize Your Feed
            </div>
            <p className="font-sans text-sm text-charcoal">
              Follow topics, sources, or events to surface what matters to you.
            </p>
          </div>
          <Link
            href="/topics"
            className="font-sans text-xs font-bold text-paper bg-ink px-4 py-2 hover:bg-charcoal transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Explore Topics →
          </Link>
        </div>
      )}

      {/* ── Fallback notice ──────────────────────────────────────── */}
      {hasFollows && isFallback && (
        <div className="mb-8 p-4 border border-developing-border border-l-4 border-l-developing bg-developing-soft">
          <p className="font-sans text-sm text-charcoal">
            <span className="font-bold">No activity in your followed topics today.</span>{' '}
            Showing top active intelligence instead.{' '}
            <Link href="/settings" className="underline text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded">Manage follows →</Link>
          </p>
        </div>
      )}

      {/* ── Personalization: one-line explanation + Reset ───────── */}
      <PersonalizationBar cold={isColdStart(profile)} onReset={handleReset} />

      {/* ── Section label ────────────────────────────────────────── */}
      <div className="mb-8">
        <SectionLabel>
          {showingCatchUp
            ? 'Changed Since Your Last Visit'
            : hasFollows && !isFallback
              ? 'Your Intelligence Briefing'
              : 'Top Event Intelligence'}
        </SectionLabel>
      </div>

      {displayEntries.length === 0 ? (
        <p className="font-sans text-sm text-slate italic">No events to display.</p>
      ) : (
        <>
          {/* ── Desktop: Lead + Sidebar layout ───────────────────── */}
          <div className="hidden lg:grid lg:grid-cols-3 lg:gap-10 mb-12">
            {/* Lead story takes 2/3 */}
            {lead && (
              <div className="col-span-2">
                {story(lead, { lead: true })}
              </div>
            )}

            {/* Latest sidebar — 1/3 */}
            {rest.length > 0 && (
              <div className="col-span-1 flex flex-col border-l border-divider pl-6">
                <div className="font-sans text-[11px] font-bold tracking-widest uppercase text-slate mb-4">
                  Latest Developments
                </div>
                <div className="flex flex-col divide-y divide-divider">
                  {rest.slice(0, 5).map(entry => (
                    <div key={entry.item.hash || `ev-${entry.item.id}`} className="py-3 first:pt-0">
                      {story(entry, { compact: true })}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Grid for remaining stories (desktop) */}
          {rest.length > 5 && (
            <div className="hidden lg:block">
              <Divider className="mb-8" />
              <div className="font-sans text-[11px] font-bold tracking-widest uppercase text-slate mb-6">
                More Intelligence
              </div>
              <div className="grid grid-cols-2 xl:grid-cols-3 gap-6">
                {rest.slice(5).map(entry => (
                  <div key={entry.item.hash || `ev-${entry.item.id}`}>{story(entry)}</div>
                ))}
              </div>
            </div>
          )}

          {/* ── Mobile/Tablet: Single column list ────────────────── */}
          <div className="lg:hidden flex flex-col divide-y divide-divider">
            {lead && (
              <div className="pb-6">
                {story(lead, { lead: true })}
              </div>
            )}
            {rest.map(entry => (
              <div key={entry.item.hash || `ev-${entry.item.id}`} className="py-6">
                {story(entry)}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
