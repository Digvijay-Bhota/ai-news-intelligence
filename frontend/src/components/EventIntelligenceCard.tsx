'use client';

import React from 'react';
import Link from 'next/link';
import type { ClaimAgreementSummary, EventIntelligenceItem } from '../lib/eventIntelligence';
import { formatRelativeTime } from '../lib/utils';

function statusBadgeConfig(freshness: EventIntelligenceItem['freshness']): {
  label: string;
  classes: string;
  dotClass: string;
} {
  if (freshness === 'developing') {
    return {
      label: 'Developing',
      classes: 'bg-developing-soft text-developing border-developing-border',
      dotClass: 'bg-developing',
    };
  }
  if (freshness === 'stale') {
    return {
      label: 'Stale',
      classes: 'bg-surface-subtle text-slate border-border',
      dotClass: 'bg-muted',
    };
  }
  return {
    label: 'Active',
    classes: 'bg-accent-soft text-accent border-accent-border',
    dotClass: 'bg-accent',
  };
}

function agreementBadgeConfig(agreement: ClaimAgreementSummary): {
  label: string;
  classes: string;
  symbol: string;
} | null {
  if (agreement.state === 'mixed') {
    return {
      label: `Mixed: ${agreement.consensusCount} agree · ${agreement.disputedCount} differ`,
      classes: 'bg-developing-soft text-developing border-developing-border',
      symbol: '⇄',
    };
  }
  if (agreement.state === 'differ') {
    return {
      label: `Sources differ (${agreement.disputedCount} ${agreement.disputedCount === 1 ? 'claim' : 'claims'})`,
      classes: 'bg-breaking-soft text-breaking border-breaking-border',
      symbol: '!',
    };
  }
  if (agreement.state === 'agree') {
    return {
      label: `Sources agree (${agreement.consensusCount} ${agreement.consensusCount === 1 ? 'claim' : 'claims'})`,
      classes: 'bg-positive-soft text-positive border-positive-border',
      symbol: '✓',
    };
  }
  if (agreement.state === 'evolving') {
    return {
      label: `Reporting evolving (${agreement.evolvingCount})`,
      classes: 'bg-accent-soft text-accent border-accent-border',
      symbol: '↻',
    };
  }
  if (agreement.state === 'unconfirmed') {
    return {
      label: `Unconfirmed (${agreement.unconfirmedCount})`,
      classes: 'bg-developing-soft text-developing border-developing-border',
      symbol: '?',
    };
  }
  return null;
}

function sourceLabel(count: number | null): string {
  if (count === null) return 'Source count unavailable';
  return `${count} ${count === 1 ? 'source' : 'sources'}`;
}

function articleLabel(count: number): string {
  return `${count} ${count === 1 ? 'article' : 'articles'}`;
}

export function EventIntelligenceCard({
  item,
  rank,
}: {
  item: EventIntelligenceItem;
  rank: number;
}) {
  const isMultiSource = item.coverageTier === 'multi-source';
  const status = statusBadgeConfig(item.freshness);
  const agreementBadge = agreementBadgeConfig(item.agreement);
  const titleId = `intel-event-${item.hash}`;
  const eventHref = `/events/${item.hash}`;

  // Multi-source stories get prominent solid surface + accent bar;
  // single-source / uncorroborated stories stay visually restrained.
  const cardToneClass = isMultiSource
    ? `bg-surface border border-border border-l-4 ${
        item.freshness === 'developing'
          ? 'border-l-developing'
          : item.freshness === 'stale'
            ? 'border-l-divider'
            : 'border-l-accent'
      } hover:border-ink`
    : 'bg-paper border border-dashed border-border border-l-2 border-l-divider hover:border-slate';

  const hasDetailInsights =
    item.detailLoaded && (item.briefSnippet !== null || agreementBadge !== null);

  return (
    <article
      aria-labelledby={titleId}
      data-coverage-tier={item.coverageTier}
      className={`group flex min-w-0 flex-col rounded-lg p-4 sm:p-5 transition-colors motion-reduce:transition-none ${cardToneClass}`}
    >
      {/* Top status & coverage row */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 font-sans text-xs">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span
            className="font-mono text-[11px] font-bold tabular-nums text-slate"
            aria-label={`Rank ${rank}`}
          >
            #{String(rank).padStart(2, '0')}
          </span>

          <span
            className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider ${status.classes}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${status.dotClass}`} aria-hidden="true" />
            {status.label}
          </span>

          {isMultiSource ? (
            <span className="inline-flex items-center gap-1 rounded border border-positive-border bg-positive-soft px-2 py-0.5 text-[11px] font-bold text-positive">
              <span aria-hidden="true">◆</span>
              Multi-source · {sourceLabel(item.sourceCount)}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded border border-border bg-surface-subtle px-2 py-0.5 text-[11px] font-semibold text-slate">
              <span aria-hidden="true">◇</span>
              {item.coverageTier === 'unknown'
                ? 'Source count unavailable'
                : `Single-source · ${sourceLabel(item.sourceCount)} (uncorroborated)`}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 text-xs text-slate whitespace-nowrap">
          <Link
            href={`${eventHref}#source-material`}
            aria-label={`Original articles for: ${item.title}`}
            className="rounded hover:text-ink hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {articleLabel(item.articleCount)}
          </Link>
          <span className="text-muted" aria-hidden="true">·</span>
          {item.lastUpdatedAt !== null ? (
            <time dateTime={new Date(item.lastUpdatedAt * 1000).toISOString()}>
              Updated {formatRelativeTime(item.lastUpdatedAt)}
            </time>
          ) : (
            <span>Update time unavailable</span>
          )}
        </div>
      </div>

      {/* Headline */}
      <h3
        id={titleId}
        className={`mb-1.5 font-serif font-bold leading-snug tracking-[-0.01em] ${
          isMultiSource ? 'text-xl sm:text-2xl text-ink' : 'text-lg sm:text-xl text-charcoal'
        }`}
      >
        <Link
          href={eventHref}
          className="rounded hover:text-accent hover:underline decoration-accent underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {item.title}
        </Link>
      </h3>

      {/* One-line description */}
      {item.description ? (
        <p className="mb-3 font-sans text-sm text-slate line-clamp-1">
          {item.description}
        </p>
      ) : (
        <p className="mb-3 font-sans text-sm text-muted italic">
          No summary description available yet.
        </p>
      )}

      {/* Brief snippet & agree/differ intelligence (only when detail loaded for top <= 8) */}
      {hasDetailInsights && (
        <div
          className={`mb-3 rounded-md border p-3.5 space-y-2.5 ${
            isMultiSource
              ? 'border-border bg-surface-subtle'
              : 'border-divider bg-surface'
          }`}
        >
          {agreementBadge && isMultiSource && (
            <div className="flex flex-col sm:flex-row sm:items-center gap-2">
              <span
                className={`inline-flex self-start sm:self-auto items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider shrink-0 ${agreementBadge.classes}`}
              >
                <span aria-hidden="true">{agreementBadge.symbol}</span>
                {agreementBadge.label}
              </span>
              {item.agreement.sampleClaim && (
                <span className="font-sans text-xs text-charcoal line-clamp-2 sm:line-clamp-1 min-w-0 flex-1">
                  {item.agreement.sampleClaim}
                </span>
              )}
            </div>
          )}

          {!agreementBadge && !isMultiSource && (
            <p className="font-sans text-xs text-slate">
              Single-source reporting — cross-outlet agreement check requires 2+ sources.
            </p>
          )}

          {item.briefSnippet && (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 font-sans text-[11px] font-bold uppercase tracking-wider text-slate">
                <span>{isMultiSource ? 'Intelligence brief' : 'Single-source summary'}</span>
                {item.briefIsStale && (
                  <span className="font-normal normal-case tracking-normal text-developing">
                    (predates latest reports)
                  </span>
                )}
              </div>
              <p className="font-sans text-sm leading-relaxed text-charcoal line-clamp-2">
                {item.briefSnippet}
              </p>
            </div>
          )}

          {item.topSources.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1 font-sans text-xs text-slate">
              <span className="font-semibold text-charcoal">Outlets:</span>
              <span>{item.topSources.slice(0, 4).join(', ')}</span>
              {item.topSources.length > 4 && (
                <span>+{item.topSources.length - 4} more</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Honest prompt when single-source and no detail block is rendered */}
      {!hasDetailInsights && !isMultiSource && item.coverageTier === 'single-source' && (
        <p className="mb-3 font-sans text-xs text-slate">
          Reported by a single outlet — awaiting independent corroboration.
        </p>
      )}

      {/* Footer link */}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-divider pt-3 font-sans text-xs">
        <span className="text-slate">
          {item.detailLoaded && isMultiSource && !agreementBadge
            ? 'Cross-source claim comparison not yet generated'
            : !item.detailLoaded
              ? 'Open event for full brief & source matrix'
              : 'Source-grounded event record'}
        </span>
        <Link
          href={eventHref}
          aria-label={`View event details for ${item.title}`}
          className="inline-flex items-center gap-1 rounded font-bold uppercase tracking-widest text-accent hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Event dossier <span aria-hidden="true">→</span>
        </Link>
      </div>
    </article>
  );
}
