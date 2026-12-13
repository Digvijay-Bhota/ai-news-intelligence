'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { categoryKey, categoryStyle } from '../lib/categories';
import { httpsImageUrl, imageLinkHostname, type ResolvedStoryImage } from '../lib/storyMedia';

interface StoryMediaPlateProps {
  /** Optional card link around the visual frame; omit on standalone event pages. */
  href?: string;
  image?: ResolvedStoryImage | null;
  category?: string | null;
  lead?: boolean;
  /** Show credit / Original link beneath the visual. Pass false for compact image-only event cards. */
  showCaption?: boolean;
  /** Descriptive alt text (event title on hero; decorative "" on story cards). */
  alt?: string;
  /** Render taller hero proportions with visible figcaption styling. */
  variant?: 'card' | 'hero';
  /** Hint eager loading for above-the-fold hero and lead card imagery. */
  priority?: boolean;
}

export function StoryMediaPlate({
  href,
  image,
  category,
  lead = false,
  showCaption = true,
  alt = '',
  variant = 'card',
  priority = false,
}: StoryMediaPlateProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const url = httpsImageUrl(image?.url);
  const showImage = url !== null && failedUrl !== url;
  const style = categoryStyle(category);
  const isHero = variant === 'hero';
  const credit = showImage && showCaption
    ? (image?.credit?.trim() || (isHero ? image?.sourceName?.trim() : null) || null)
    : null;
  const sourceUrl = showImage && showCaption ? image?.sourceUrl?.trim() : null;
  const sourceName = showImage && showCaption ? image?.sourceName?.trim() : null;
  const linkLabel = imageLinkHostname(sourceUrl) || sourceName;

  const frameClass = isHero
    ? 'relative aspect-[16/9] max-h-[420px] w-full overflow-hidden rounded-xl border border-divider bg-skeleton'
    : `relative aspect-[16/9] w-full overflow-hidden bg-skeleton ${
        lead ? 'lg:aspect-auto lg:h-full lg:min-h-[16rem]' : ''
      }`;

  const frameContent = (
    <div className={frameClass}>
      {showImage ? (
        // eslint-disable-next-line @next/next/no-img-element -- publisher-hosted image on an approved host; next/image is not configured for them
        <img
          src={url}
          alt={isHero ? alt : ''}
          loading={priority ? 'eager' : 'lazy'}
          decoding="async"
          onError={() => setFailedUrl(url)}
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : (
        <div
          data-testid={isHero ? 'event-hero-placeholder' : 'story-card-placeholder'}
          data-category={categoryKey(category)}
          className={`story-tile absolute inset-0 flex items-end ${isHero ? 'p-5 sm:p-6' : 'p-4'}`}
          style={{ '--tile-h': style.hue, '--tile-h2': (style.hue + 24) % 360 } as React.CSSProperties}
        >
          <span className="font-sans text-xs font-semibold uppercase tracking-[0.14em] opacity-80">
            {style.label}
          </span>
        </div>
      )}
    </div>
  );

  const hasCaption = showCaption && Boolean(credit || sourceUrl);
  const caption = hasCaption && (
    <div
      className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 font-sans text-[11px] leading-snug text-muted ${
        isHero ? 'mt-2' : 'px-5 pt-1 sm:px-6'
      }`}
    >
      {credit && (
        <span data-testid={isHero ? 'event-hero-credit' : 'story-card-credit'}>
          Image: {credit}
        </span>
      )}
      {credit && sourceUrl && <span aria-hidden="true">·</span>}
      {sourceUrl && (
        <a
          href={sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[44px] items-center py-2 font-medium text-accent hover:underline underline-offset-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {linkLabel ? `Original: ${linkLabel}` : 'Original article'} <span aria-hidden="true">↗</span>
        </a>
      )}
    </div>
  );

  if (isHero) {
    return (
      <figure className="mt-6">
        {frameContent}
        {caption && <figcaption>{caption}</figcaption>}
      </figure>
    );
  }

  return (
    <div className={lead ? 'flex flex-col lg:w-1/2 lg:shrink-0' : ''}>
      {href ? (
        <Link href={href} tabIndex={-1} aria-hidden="true" className={`block ${lead ? 'lg:flex-1' : ''}`}>
          {frameContent}
        </Link>
      ) : (
        <div className={lead ? 'lg:flex-1' : ''}>{frameContent}</div>
      )}
      {caption}
    </div>
  );
}
