'use client';

import React from 'react';
import Link from 'next/link';
import { formatRelativeTime } from '../lib/utils';
import type { ResolvedStoryImage } from '../lib/storyMedia';
import { StoryMediaPlate } from './StoryMediaPlate';

export type StoryCardImage = ResolvedStoryImage;

export interface StoryCardProps {
  /** Where the headline and image lead (the article or event page). */
  href: string;
  title: string;
  summary?: string | null;
  image?: StoryCardImage | null;
  category?: string | null;
  /** Source name, e.g. "The Verge", or a short list. */
  source?: React.ReactNode;
  /** Unix seconds. */
  publishedAt?: number | null;
  /** Link to the original reporting. */
  original: React.ReactNode;
  /** Quiet line above the headline (e.g. "New story"). */
  eyebrow?: React.ReactNode;
  /** Small controls on the right of the footer (save, follow...). */
  actions?: React.ReactNode;
  /** Extra content between the summary and the footer. */
  children?: React.ReactNode;
  headingLevel?: 'h2' | 'h3';
  lead?: boolean;
  /** Show media caption (credit / original link); defaults true, false for compact event cards. */
  showMediaCaption?: boolean;
  /** Opt-in high fetch priority and tile-underlay fade-in (home lead card only). */
  highFetchPriority?: boolean;
  onTitleClick?: () => void;
}

/**
 * The shared story card: image (or tinted placeholder) on top, headline, a short
 * summary, source and relative time, and a link to the original.
 */
export function StoryCard({
  href,
  title,
  summary,
  image,
  category,
  source,
  publishedAt,
  original,
  eyebrow,
  actions,
  children,
  headingLevel = 'h2',
  lead = false,
  showMediaCaption = true,
  highFetchPriority = false,
  onTitleClick,
}: StoryCardProps) {
  const Heading = headingLevel;

  return (
    <article
      className={`group flex h-full flex-col overflow-hidden rounded-2xl border border-divider bg-surface shadow-sm transition-colors motion-reduce:transition-none hover:border-border ${
        lead ? 'lg:flex-row' : ''
      }`}
    >
      <StoryMediaPlate
        href={href}
        image={image}
        category={category}
        lead={lead}
        priority={lead}
        highFetchPriority={highFetchPriority}
        showCaption={showMediaCaption}
      />

      <div className="flex min-w-0 flex-1 flex-col gap-3 p-5 sm:p-6">
        {eyebrow && <div className="font-sans text-xs font-medium text-slate">{eyebrow}</div>}

        <Heading
          className={`font-serif font-semibold leading-snug text-ink ${
            lead ? 'text-2xl sm:text-3xl' : 'text-xl'
          }`}
        >
          <Link
            href={href}
            onClick={onTitleClick}
            className="rounded group-hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {title}
          </Link>
        </Heading>

        {summary && (
          <p
            className={`font-sans text-[15px] leading-relaxed text-slate ${lead ? 'line-clamp-4' : 'line-clamp-3'}`}
          >
            {summary}
          </p>
        )}

        {children}

        {(source || publishedAt) ? (
          <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 pt-1 font-sans text-sm text-slate">
            {source && <span className="font-medium text-charcoal">{source}</span>}
            {source && publishedAt ? <span aria-hidden="true">·</span> : null}
            {publishedAt ? (
              <time dateTime={new Date(publishedAt * 1000).toISOString()}>{formatRelativeTime(publishedAt)}</time>
            ) : null}
          </div>
        ) : (
          <div className="mt-auto" aria-hidden="true" />
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-3">
          <div className="font-sans text-sm font-medium text-accent">{original}</div>
          {actions && <div className="flex items-center gap-1">{actions}</div>}
        </div>
      </div>
    </article>
  );
}

/** Style for the "read the original" link inside a StoryCard footer. */
export const storyOriginalLinkClass =
  'inline-flex min-h-[44px] items-center gap-1 py-2 rounded hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

