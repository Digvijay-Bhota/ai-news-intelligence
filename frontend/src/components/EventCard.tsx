'use client';

import React from 'react';
import Link from 'next/link';
import type { EventSummary, PersonalizedFeedItem, SinceLastSeenInfo } from '../types';
import { formatRelativeTime, plural } from '../lib/utils';
import { eventSummaryImage } from '../lib/storyMedia';
import { FollowButton } from './FollowButton';
import { Kicker, Metadata } from './Foundations';
import { SourceChip } from './Editorial/SourceChip';
import { StoryCard } from './StoryCard';

/**
 * Links to the event page's list of original articles (each of which links to
 * the publisher), so every event card leads to its sources in one click.
 */
function SourceListLink({ hash, title, children }: { hash: string; title: string; children: React.ReactNode }) {
  return (
    <Link
      href={`/events/${hash}#source-material`}
      aria-label={`Original articles for: ${title}`}
      className="inline-flex min-h-[44px] items-center py-2 rounded hover:text-ink hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      {children}
    </Link>
  );
}

interface EventCardProps {
  /** Personalized feed items also carry the event id and since-last-seen info. */
  event: EventSummary & Pick<PersonalizedFeedItem, 'id' | 'since_last_seen'>;
  matchedReason?: string | null;
  rankReasons?: string[];
  briefVersion?: number;
  score?: number;
  compact?: boolean;
  sinceLastSeen?: SinceLastSeenInfo;
  onMarkRead?: (eventHash: string, eventId?: number) => void;
  /** Render as the lead story (large, prominent) */
  lead?: boolean;
}

function kickerFromContext(
  delta: SinceLastSeenInfo | undefined,
  freshness: string,
  severity: string,
  rankReasons: string[],
  briefVersion: number,
): { text: string; type: 'developing' | 'breaking' | 'positive' | 'accent' | 'default' } {
  // Since-last-seen takes first priority
  if (delta?.change_type === 'NEW_EVENT') return { text: 'New Story', type: 'positive' };
  if (delta?.change_type === 'NARRATIVE_EVOLVED') return { text: 'Story Evolved', type: 'developing' };
  if (delta?.change_type === 'CROSS_SOURCE_PERSPECTIVE') return { text: 'New Perspectives', type: 'accent' };
  if (delta?.change_type === 'NEW_REPORTING' && (delta?.new_article_count ?? 0) > 0) return { text: `+${delta?.new_article_count} New Reports`, type: 'accent' };

  // Severity
  if (severity === 'critical') return { text: 'Critical Update', type: 'developing' };

  // Freshness
  if (freshness === 'developing') return { text: 'Developing Story', type: 'developing' };

  // Follow context
  const followReason = rankReasons.find(r => r.startsWith('Following') || r.startsWith('Topic') || r.startsWith('Source'));
  if (followReason) return { text: 'Because You Follow', type: 'accent' };

  // Intelligence enrichment
  const evolved = rankReasons.find(r => r.startsWith('Narrative Evolved'));
  if (evolved || briefVersion >= 2) return { text: 'Intelligence Updated', type: 'developing' };

  const crossSource = rankReasons.find(r => r.startsWith('Cross-Source'));
  if (crossSource) return { text: 'Multi-Source Analysis', type: 'accent' };

  return { text: 'Active Intelligence', type: 'default' };
}

export function EventCard({
  event,
  matchedReason,
  rankReasons,
  briefVersion,
  compact = false,
  sinceLastSeen,
  onMarkRead,
  lead = false,
}: EventCardProps) {
  const activeReasons = rankReasons || event.rank_reasons || (matchedReason ? [matchedReason] : []);
  const effectiveBriefVersion = briefVersion ?? event.brief_version ?? 0;
  const delta = sinceLastSeen || event.since_last_seen;

  const kicker = kickerFromContext(delta, event.freshness, event.severity, activeReasons, effectiveBriefVersion);

  const sourceLabel = (
    <>
      {event.sources && event.sources.length > 0 ? event.sources[0] : null}
      {(event.source_count ?? 0) > 1 && (
        <span className="font-normal text-slate"> +{(event.source_count ?? 0) - 1} more</span>
      )}
    </>
  );
  const hasSource = !!(event.sources && event.sources.length > 0);
  const articleLabel = plural(event.article_count, 'article');
  const handleOpen = () => onMarkRead?.(event.hash, event.id);

  if (compact) {
    return (
      <article className="group flex flex-col gap-1 rounded-xl px-3 py-3 hover:bg-surface-subtle transition-colors motion-reduce:transition-none">
        <h3 className="font-sans font-semibold text-ink leading-snug text-sm group-hover:text-accent transition-colors line-clamp-2">
          <Link
            href={`/events/${event.hash}`}
            onClick={handleOpen}
            className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
          >
            {event.title}
          </Link>
        </h3>
        <Metadata>
          <SourceListLink hash={event.hash} title={event.title}>
            {hasSource ? <SourceChip name={event.sources![0]} /> : <span>{articleLabel}</span>}
          </SourceListLink>
          {event.last_published_at && <span>{formatRelativeTime(event.last_published_at)}</span>}
        </Metadata>
      </article>
    );
  }

  // Standard and lead: reuse the shared card with /events lead image (fallback to category tile).
  const eventCategory = typeof event.category === 'string' ? event.category : null;
  return (
    <StoryCard
      href={`/events/${event.hash}`}
      title={event.title}
      summary={event.description}
      image={eventSummaryImage(event)}
      category={eventCategory}
      source={hasSource ? sourceLabel : null}
      publishedAt={event.last_published_at}
      headingLevel={lead ? 'h2' : 'h3'}
      lead={lead}
      showMediaCaption={lead}
      onTitleClick={handleOpen}
      eyebrow={<Kicker type={kicker.type} className="mb-0">{kicker.text}</Kicker>}
      original={
        <SourceListLink hash={event.hash} title={event.title}>
          {event.article_count === 1 ? 'Original article (1)' : `Original articles (${event.article_count})`}
        </SourceListLink>
      }
      actions={<FollowButton targetType="event" targetId={event.hash} targetName={event.title} compact />}
    />
  );
}
