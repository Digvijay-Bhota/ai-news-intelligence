/**
 * EventBriefCard — Phase 9: Grounded AI Event Briefing
 *
 * Renders the AI Intelligence Brief for an event with strict provenance display.
 * Handles all lifecycle states: completed, generating, failed, unavailable, stale.
 */

import React from 'react';
import { EventBrief, EventBriefMetadata, EventBriefAttempt, Article } from '../types';
import { getBriefUpdateNotice } from '../lib/briefStatus';
import { plural } from '../lib/utils';

interface EventBriefCardProps {
  brief: EventBrief | null;
  brief_metadata: EventBriefMetadata | null;
  latest_attempt?: EventBriefAttempt | null;
  articles?: Article[];
  /** Omit the summary when the page already shows it (e.g. the event detail header). */
  hideSummary?: boolean;
}

function EntityTypeBadge({ type }: { type: string }) {
  const normalized = type.toLowerCase();
  let classes = 'bg-surface-subtle text-charcoal border-border';
  if (normalized === 'person') classes = 'bg-accent-soft text-accent border-accent-border';
  else if (normalized === 'organization' || normalized === 'org') classes = 'bg-accent-soft text-accent border-accent-border';
  else if (normalized === 'location' || normalized === 'place') classes = 'bg-positive-soft text-positive border-positive-border';
  else if (normalized === 'technology' || normalized === 'product') classes = 'bg-synthesis-soft text-synthesis border-synthesis-border';
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide border ${classes}`}>
      {type}
    </span>
  );
}

function BriefSkeleton() {
  return (
    <div className="animate-pulse space-y-4">
      <div className="h-4 bg-skeleton rounded w-3/4" />
      <div className="h-4 bg-skeleton rounded w-full" />
      <div className="h-4 bg-skeleton rounded w-5/6" />
      <div className="h-4 bg-skeleton rounded w-2/3" />
    </div>
  );
}

export function EventBriefCard({
  brief,
  brief_metadata,
  latest_attempt = null,
  articles = [],
  hideSummary = false,
}: EventBriefCardProps) {
  const status = brief_metadata?.status ?? (brief ? 'completed' : 'unavailable');

  // Build article lookup for provenance display
  const articleById = new Map<number, Article>();
  for (const a of articles) {
    articleById.set(a.id, a);
  }

  // ── Unavailable State ──────────────────────────────────────
  if (status === 'unavailable' || (!brief && !brief_metadata)) {
    return (
      <section
        aria-label="AI Intelligence Brief"
        className="mb-8 p-6 bg-surface rounded-xl border border-border shadow-sm"
      >
        <div className="flex items-center gap-2 mb-4">
          <span className="w-2 h-2 rounded-full bg-muted" aria-hidden="true" />
          <h2 className="text-lg font-bold text-ink">Intelligence Brief</h2>
          <span className="ml-auto text-[10px] px-2 py-0.5 rounded-full font-semibold bg-surface-subtle text-slate border border-border uppercase tracking-wide">
            Not yet generated
          </span>
        </div>
        <p className="text-sm text-slate leading-relaxed">
          The grounded intelligence brief for this event has not been synthesized yet. Briefs are generated automatically during pipeline runs when sufficient article coverage is available.
        </p>
      </section>
    );
  }

  // ── Generating State ───────────────────────────────────────
  if (!brief && status === 'generating') {
    return (
      <section
        aria-label="AI Intelligence Brief — generating"
        className="mb-8 p-6 bg-surface rounded-xl border border-accent-border shadow-sm"
      >
        <div className="flex items-center gap-2 mb-4">
          <span className="relative flex h-2 w-2" aria-hidden="true">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-accent opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-accent" />
          </span>
          <h2 className="text-lg font-bold text-ink">Intelligence Brief</h2>
          <span className="ml-auto text-[10px] px-2 py-0.5 rounded-full font-semibold bg-accent-soft text-accent border border-accent-border uppercase tracking-wide">
            Synthesizing
          </span>
        </div>
        <p className="text-sm text-accent mb-4">
          Intelligence synthesis in progress — grounding claims against {typeof brief_metadata?.article_count === 'number' ? plural(brief_metadata.article_count, 'article') : 'available articles'}.
        </p>
        <BriefSkeleton />
      </section>
    );
  }

  // ── Deferred State ─────────────────────────────────────────
  if (!brief && status === 'deferred') {
    return (
      <section
        aria-label="AI Intelligence Brief — delayed"
        className="mb-8 p-6 bg-surface rounded-xl border border-developing-border shadow-sm"
      >
        <div className="flex items-center gap-2 mb-3">
          <span className="w-2 h-2 rounded-full bg-developing" aria-hidden="true" />
          <h2 className="text-lg font-bold text-ink">Intelligence Brief</h2>
          <span className="ml-auto text-[10px] px-2 py-0.5 rounded-full font-semibold bg-developing-soft text-developing border border-developing-border uppercase tracking-wide">
            Delayed
          </span>
        </div>
        <p className="text-sm text-slate">
          Brief generation is temporarily delayed. The deterministic event intelligence above remains available.
        </p>
      </section>
    );
  }

  // ── Failed State ───────────────────────────────────────────
  if (status === 'failed' || !brief) {
    return (
      <section
        aria-label="AI Intelligence Brief — failed"
        className="mb-8 p-6 bg-surface rounded-xl border border-border shadow-sm"
      >
        <div className="flex items-center gap-2 mb-3">
          <span className="w-2 h-2 rounded-full bg-developing" aria-hidden="true" />
          <h2 className="text-lg font-bold text-ink">Intelligence Brief</h2>
          <span className="ml-auto text-[10px] px-2 py-0.5 rounded-full font-semibold bg-developing-soft text-developing border border-developing-border uppercase tracking-wide">
            Unavailable
          </span>
        </div>
        <p className="text-sm text-slate">
          Brief generation encountered an error. The deterministic event intelligence above remains accurate and up-to-date.
        </p>
      </section>
    );
  }

  // ── Completed State ────────────────────────────────────────
  const isStale = brief_metadata?.is_stale === true;
  const unincorporatedCount = brief_metadata?.unincorporated_article_count ?? 0;
  const updateNotice = getBriefUpdateNotice(latest_attempt, isStale, unincorporatedCount);

  return (
    <section
      aria-label="AI Intelligence Brief"
      className="mb-8 p-6 bg-surface rounded-xl border border-border shadow-sm"
    >
      {/* ── Header ── */}
      <div className="flex items-start gap-2 mb-5">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <span className="w-2 h-2 rounded-full bg-accent shrink-0" aria-hidden="true" />
          <h2 className="text-lg font-bold text-ink">Intelligence Brief</h2>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-[10px] px-2 py-0.5 rounded-full font-semibold bg-accent-soft text-accent border border-accent-border uppercase tracking-wide">
            AI Synthesis
          </span>
        </div>
      </div>

      {/* ── Update / Stale Notice ── */}
      {updateNotice && updateNotice.tone !== 'stale' ? (
        <div
          role="status"
          className={`mb-4 px-4 py-2.5 rounded-lg border text-sm flex items-center gap-2 ${
            updateNotice.tone === 'generating'
              ? 'bg-accent-soft border-accent-border text-ink'
              : 'bg-developing-soft border-developing-border text-ink'
          }`}
        >
          <span aria-hidden="true">{updateNotice.tone === 'generating' ? '↻' : '⚠'}</span>
          <span>
            {updateNotice.message}
            {unincorporatedCount > 0 &&
              ` (${unincorporatedCount} new article${unincorporatedCount !== 1 ? 's' : ''} not yet incorporated.)`}
          </span>
        </div>
      ) : (
        isStale &&
        unincorporatedCount > 0 && (
          <div className="mb-4 px-4 py-2.5 rounded-lg bg-developing-soft border border-developing-border text-sm text-ink flex items-center gap-2">
            <span aria-hidden="true">⚠</span>
            <span>
              Brief reflects an earlier event state — {unincorporatedCount} new article{unincorporatedCount !== 1 ? 's' : ''} not yet incorporated. A fresh synthesis will be generated in the next pipeline run.
            </span>
          </div>
        )
      )}

      {/* ── Provenance Metadata ── */}
      <div className="mb-5 text-xs text-slate font-mono">
        AI-synthesized from {plural(brief_metadata?.article_count ?? brief.source_references.length, 'article')} across{' '}
        {typeof brief_metadata?.source_count === 'number' ? plural(brief_metadata.source_count, 'source') : '— sources'}
        {brief_metadata?.model && ` · ${brief_metadata.model}`}
        {brief_metadata?.generated_at &&
          ` · generated ${new Date(brief_metadata.generated_at * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`}
      </div>

      {/* ── Summary ── */}
      {!hideSummary && (
        <div className="mb-6">
          <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-2">
            What is Happening
          </h3>
          <p className="text-charcoal leading-relaxed text-sm">
            {brief.summary}
          </p>
        </div>
      )}

      {/* ── Why It Matters ── */}
      <div className="mb-6">
        <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-2">
          Why It Matters
        </h3>
        <p className="text-charcoal leading-relaxed text-sm italic border-l-2 border-accent-border pl-3">
          {brief.why_it_matters}
        </p>
      </div>

      {/* ── Key Developments ── */}
      {brief.key_developments.length > 0 && (
        <div className="mb-6">
          <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-2">
            Key Developments
          </h3>
          <ul className="space-y-2">
            {brief.key_developments.map((dev, i) => (
              <li key={i} className="flex items-start gap-2 text-sm text-charcoal">
                <span className="text-accent font-mono shrink-0 mt-0.5">▸</span>
                <span>{dev}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ── Key Entities ── */}
      {brief.key_entities.length > 0 && (
        <div className="mb-6">
          <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-3">
            Key Entities
          </h3>
          <div className="flex flex-wrap gap-2">
            {brief.key_entities.map((entity, i) => (
              <div
                key={i}
                className="group relative inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-surface-subtle border border-border text-xs"
                title={entity.relevance}
              >
                <EntityTypeBadge type={entity.type} />
                <span className="font-semibold text-ink">{entity.name}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Uncertainties ── */}
      {brief.uncertainties.length > 0 && (
        <div className="mb-6">
          <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-2">
            What Remains Uncertain
          </h3>
          <div className="px-4 py-3 rounded-lg bg-surface-subtle border border-border space-y-1.5">
            {brief.uncertainties.map((unc, i) => (
              <p key={i} className="text-sm text-charcoal flex items-start gap-2">
                <span className="text-slate shrink-0">?</span>
                <span>{unc}</span>
              </p>
            ))}
          </div>
        </div>
      )}

      {/* ── Cited Sources ── */}
      {brief.source_references.length > 0 && (
        <div id="evidence-sources" className="scroll-mt-24">
          <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-2">
            Evidence Sources ({brief.source_references.length})
          </h3>
          <div className="space-y-2">
            {brief.source_references.slice(0, 6).map((ref, i) => {
              const article = articleById.get(ref.article_id);
              return (
                <div key={i} className="flex items-start gap-3 text-xs">
                  <span className="text-[10px] font-mono text-slate shrink-0 mt-0.5 w-5 text-right">
                    [{i + 1}]
                  </span>
                  <div className="min-w-0">
                    {article ? (
                      <a
                        href={article.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[44px] max-w-full items-center py-2 font-semibold text-accent hover:underline truncate rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {article.title}
                      </a>
                    ) : (
                      <span className="font-mono text-slate">
                        Article #{ref.article_id}
                      </span>
                    )}
                    <p className="text-slate mt-0.5 leading-relaxed">
                      {ref.claim_context}
                    </p>
                  </div>
                </div>
              );
            })}
            {brief.source_references.length > 6 && (
              <p className="text-xs text-slate font-mono pl-8">
                +{plural(brief.source_references.length - 6, 'additional cited source')}
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
