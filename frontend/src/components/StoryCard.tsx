'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { categoryKey, categoryStyle } from '../lib/categories';
import { formatRelativeTime } from '../lib/utils';

export interface StoryCardImage {
  /** The API's image_url, already limited to the source's approved image hosts. */
  url: string;
  credit?: string | null;
}

/** Only an https URL is ever used as an image source; anything else gets the placeholder. */
function httpsImageUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Image area of a story card: the story's own image (hotlinked from the
 * publisher, never copied) with its credit, or a clean tile tinted by
 * category when there is no image or it fails to load.
 */
function StoryMedia({
  href,
  image,
  category,
  lead,
}: {
  href: string;
  image?: StoryCardImage | null;
  category?: string | null;
  lead: boolean;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const url = httpsImageUrl(image?.url);
  const showImage = url !== null && failedUrl !== url;
  const style = categoryStyle(category);
  const credit = showImage ? image?.credit?.trim() : null;

  return (
    <div className={lead ? 'flex flex-col lg:w-1/2 lg:shrink-0' : ''}>
      <Link href={href} tabIndex={-1} aria-hidden="true" className={`block ${lead ? 'lg:flex-1' : ''}`}>
        <div
          className={`relative aspect-[16/9] w-full overflow-hidden bg-skeleton ${
            lead ? 'lg:aspect-auto lg:h-full lg:min-h-[16rem]' : ''
          }`}
        >
          {showImage ? (
            // eslint-disable-next-line @next/next/no-img-element -- publisher-hosted image on an approved host; next/image is not configured for them
            <img
              src={url}
              alt=""
              loading="lazy"
              decoding="async"
              onError={() => setFailedUrl(url)}
              className="absolute inset-0 h-full w-full object-cover"
            />
          ) : (
            <div
              data-testid="story-card-placeholder"
              data-category={categoryKey(category)}
              className="story-tile absolute inset-0 flex items-end p-4"
              style={{ '--tile-h': style.hue, '--tile-h2': (style.hue + 24) % 360 } as React.CSSProperties}
            >
              <span className="font-sans text-xs font-semibold uppercase tracking-[0.14em] opacity-80">
                {style.label}
              </span>
            </div>
          )}
        </div>
      </Link>
      {credit && (
        <p className="px-5 pt-2 font-sans text-[11px] leading-snug text-muted sm:px-6" data-testid="story-card-credit">
          Image: {credit}
        </p>
      )}
    </div>
  );
}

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
  onTitleClick,
}: StoryCardProps) {
  const Heading = headingLevel;

  return (
    <article
      className={`group flex h-full flex-col overflow-hidden rounded-2xl border border-divider bg-surface shadow-sm transition-colors motion-reduce:transition-none hover:border-border ${
        lead ? 'lg:flex-row' : ''
      }`}
    >
      <StoryMedia href={href} image={image} category={category} lead={lead} />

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
  'inline-flex items-center gap-1 rounded hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

