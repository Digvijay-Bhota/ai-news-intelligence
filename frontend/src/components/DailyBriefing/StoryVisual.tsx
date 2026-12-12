'use client';

import React, { useState } from 'react';

/**
 * Story visual: renders a real image when a URL is supplied and falls back to a
 * restrained, topic-tinted editorial plate when the image is missing or fails to
 * load. The fallback is decorative (aria-hidden) and never depicts story content.
 */

const EDITORIAL_TONES = [
  { tint: 'bg-accent/[0.06]', rule: 'bg-accent' },
  { tint: 'bg-ink/[0.04]', rule: 'bg-ink/70' },
  { tint: 'bg-developing/[0.06]', rule: 'bg-developing' },
  { tint: 'bg-positive/[0.05]', rule: 'bg-positive' },
  { tint: 'bg-slate/[0.07]', rule: 'bg-slate' },
  { tint: 'bg-breaking/[0.05]', rule: 'bg-breaking' },
];

function toneFor(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return EDITORIAL_TONES[h % EDITORIAL_TONES.length];
}

interface StoryVisualProps {
  /** Seed for the fallback plate; the topic keeps related stories consistent. */
  seed: string;
  label?: string | null;
  src?: string | null;
  alt?: string;
  /** Lead image loads eagerly; all others are lazy. */
  priority?: boolean;
  className?: string;
}

export function StoryVisual({ seed, label, src, alt = '', priority = false, className = '' }: StoryVisualProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = !!src && failedSrc !== src;

  if (showImage) {
    return (
      <div className={`relative overflow-hidden bg-skeleton ${className}`}>
        {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary external URLs; next/image is not configured for them */}
        <img
          src={src}
          alt={alt}
          loading={priority ? 'eager' : 'lazy'}
          decoding="async"
          onError={() => setFailedSrc(src)}
          className="absolute inset-0 h-full w-full object-cover"
        />
      </div>
    );
  }

  const tone = toneFor(label || seed);

  return (
    <div
      aria-hidden="true"
      data-testid="story-visual-fallback"
      className={`relative flex flex-col justify-end overflow-hidden bg-paper ${
        priority && label ? 'p-5 sm:p-6' : label ? 'px-5 py-3.5' : 'px-5 py-2.5 sm:px-6'
      } ${className}`}
    >
      <div className={`pointer-events-none absolute inset-0 ${tone.tint}`} />
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.04]"
        style={{
          backgroundImage:
            'linear-gradient(to right, currentColor 1px, transparent 1px), linear-gradient(to bottom, currentColor 1px, transparent 1px)',
          backgroundSize: '28px 28px',
        }}
      />
      <div className="relative z-10 min-w-0">
        <span className={`block h-0.5 w-8 ${tone.rule} ${label ? 'mb-2' : ''}`} />
        {label && (
          <span
            className={
              priority
                ? 'block font-serif text-lg sm:text-xl font-bold leading-tight text-charcoal/85 line-clamp-2'
                : 'block font-sans text-[11px] font-bold uppercase tracking-[0.16em] text-slate line-clamp-1'
            }
          >
            {label}
          </span>
        )}
      </div>
    </div>
  );
}
