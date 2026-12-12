/**
 * ClaimComparisonCard — Phase 10: Cross-Source Intelligence UX
 *
 * Visualizes claim consensus, conflicting reporting, and source positioning.
 * Allows analysts to compare how different newsrooms report the same development.
 */

import React from 'react';
import { ClaimComparison, ClaimComparisonMetadata, Article } from '../types';

interface ClaimComparisonCardProps {
  claim_comparisons: ClaimComparison[];
  claim_comparison_metadata: ClaimComparisonMetadata | null;
  articles?: Article[];
}

function ClaimStatusBadge({ status }: { status: string }) {
  const norm = status.toLowerCase();
  let classes = 'bg-surface-subtle text-charcoal border-border';
  let label = status;

  if (norm === 'consensus') {
    classes = 'bg-positive-soft text-positive border-positive-border';
    label = 'Newsroom Consensus';
  } else if (norm === 'disputed') {
    classes = 'bg-breaking-soft text-breaking border-breaking-border';
    label = 'Conflicting Coverage';
  } else if (norm === 'evolving') {
    classes = 'bg-accent-soft text-accent border-accent-border';
    label = 'Rapidly Evolving';
  } else if (norm === 'unconfirmed') {
    classes = 'bg-developing-soft text-developing border-developing-border';
    label = 'Single-Source / Unconfirmed';
  }

  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${classes}`}>
      {label}
    </span>
  );
}

export function ClaimComparisonCard({
  claim_comparisons,
  articles = [],
}: ClaimComparisonCardProps) {
  // Article lookup map for links
  const articleById = new Map<number, Article>();
  for (const a of articles) {
    articleById.set(a.id, a);
  }

  if (!claim_comparisons || claim_comparisons.length === 0) {
    return (
      <section
        aria-label="Cross-Source Claim Intelligence"
        className="mb-8 p-6 bg-surface rounded-xl border border-border shadow-sm"
      >
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-synthesis" aria-hidden="true" />
            <h2 className="text-lg font-bold text-ink">
              Cross-Source Intelligence
            </h2>
          </div>
          <span className="text-[10px] px-2 py-0.5 rounded-full font-semibold bg-surface-subtle text-slate border border-border uppercase">
            Awaiting Multi-Source Depth
          </span>
        </div>
        <p className="text-sm text-slate leading-relaxed">
          Cross-source claim comparison activates when multiple independent newsrooms report on this story. As additional sources cover this event, reporting consensus and contradictions will be analyzed automatically.
        </p>
      </section>
    );
  }

  // Count statuses for summary
  const consensusCount = claim_comparisons.filter(c => c.status === 'consensus').length;
  const disputedCount = claim_comparisons.filter(c => c.status === 'disputed').length;

  return (
    <section
      aria-label="Cross-Source Claim Intelligence"
      className="mb-8 p-6 bg-surface rounded-xl border border-synthesis-border shadow-sm"
    >
      {/* ── Header ── */}
      <div className="flex items-start justify-between gap-3 mb-5">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="w-2 h-2 rounded-full bg-synthesis" aria-hidden="true" />
            <h2 className="text-lg font-bold text-ink">
              Cross-Source Intelligence — Consensus & Conflict
            </h2>
          </div>
          <p className="text-xs text-slate font-mono">
            {claim_comparisons.length} discrete factual claims analyzed
            {consensusCount > 0 && ` · ${consensusCount} consensus`}
            {disputedCount > 0 && ` · ${disputedCount} disputed`}
          </p>
        </div>
        <span className="text-[10px] px-2 py-0.5 rounded-full font-semibold bg-synthesis-soft text-synthesis border border-synthesis-border uppercase tracking-wide">
          Multi-Source Matrix
        </span>
      </div>

      {/* ── Claims List ── */}
      <div className="space-y-4">
        {claim_comparisons.map((item, i) => (
          <div
            key={i}
            className="p-4 rounded-lg bg-surface-subtle border border-border"
          >
            <div className="flex items-start justify-between gap-3 mb-3">
              <h3 className="text-sm font-bold text-ink leading-snug flex-1">
                {item.claim}
              </h3>
              <div className="shrink-0">
                <ClaimStatusBadge status={item.status} />
              </div>
            </div>

            {/* Reporting Outlets */}
            <div className="space-y-2 pt-2 border-t border-divider">
              {item.sources.map((src, s) => (
                <div key={s} className="text-xs flex items-start gap-2.5">
                  <span className="font-bold text-ink shrink-0 w-28 truncate pt-0.5">
                    {src.source_name}:
                  </span>
                  <div className="flex-1 min-w-0">
                    <p className="text-charcoal leading-relaxed">
                      {src.position}
                    </p>
                    {src.article_ids && src.article_ids.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        {src.article_ids.map(aId => {
                          const article = articleById.get(aId);
                          return article ? (
                            <a
                              key={aId}
                              href={article.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[10px] text-accent hover:underline font-mono truncate max-w-xs rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                            >
                              ↗ {article.title}
                            </a>
                          ) : (
                            <span key={aId} className="text-[10px] text-slate font-mono">
                              Article #{aId}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
