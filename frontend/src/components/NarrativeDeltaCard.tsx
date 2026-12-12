/**
 * NarrativeDeltaCard — Phase 10: Narrative Evolution UX
 *
 * Visualizes the semantic narrative evolution between Event Brief versions.
 * Displays newly confirmed facts, shifted claims, retractions, unchanged core, and open questions.
 */

import React from 'react';
import { NarrativeDelta, NarrativeDeltaMetadata, Article } from '../types';

interface NarrativeDeltaCardProps {
  narrative_delta: NarrativeDelta | null;
  narrative_delta_metadata: NarrativeDeltaMetadata | null;
  brief_version?: number;
  articles?: Article[];
}

function ChangeTypeBadge({ type }: { type: string }) {
  const norm = type.toLowerCase();
  let classes = 'bg-accent-soft text-accent border-accent-border';
  if (norm === 'contradicted' || norm === 'retracted') {
    classes = 'bg-breaking-soft text-breaking border-breaking-border';
  } else if (norm === 'expanded') {
    classes = 'bg-positive-soft text-positive border-positive-border';
  } else if (norm === 'uncertain') {
    classes = 'bg-synthesis-soft text-synthesis border-synthesis-border';
  }
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${classes}`}>
      {type}
    </span>
  );
}

export function NarrativeDeltaCard({
  narrative_delta,
  brief_version = 1,
  articles = [],
}: NarrativeDeltaCardProps) {
  // Article lookup map for citation links
  const articleById = new Map<number, Article>();
  for (const a of articles) {
    articleById.set(a.id, a);
  }

  // ── Baseline State (Version 1) ─────────────────────────────
  if (!narrative_delta) {
    if (brief_version <= 1) {
      return (
        <section
          aria-label="Narrative Evolution — Baseline"
          className="mb-8 p-6 bg-surface rounded-xl border border-border shadow-sm"
        >
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-accent" aria-hidden="true" />
              <h2 className="text-lg font-bold text-ink">Narrative Evolution</h2>
            </div>
            <span className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold bg-surface-subtle text-slate border border-border uppercase">
              Baseline Brief (v1)
            </span>
          </div>
          <p className="text-sm text-slate leading-relaxed">
            This event is currently at its initial intelligence baseline (Version 1). Semantic narrative evolution tracking (newly confirmed facts, shifted claims, and retractions) will automatically activate when incoming reporting triggers Version 2.
          </p>
        </section>
      );
    }

    return null;
  }

  const prevV = narrative_delta.previous_version;
  const currV = narrative_delta.current_version;

  return (
    <section
      aria-label="Narrative Evolution"
      className="mb-8 p-6 bg-surface rounded-xl border border-accent-border shadow-sm"
    >
      {/* ── Header ── */}
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="w-2 h-2 rounded-full bg-accent" aria-hidden="true" />
            <h2 className="text-lg font-bold text-ink">
              Narrative Evolution — What Shifted
            </h2>
          </div>
          <p className="text-xs text-slate font-mono">
            Semantic diff tracking story development from Version {prevV} to Version {currV}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs font-mono font-bold px-2.5 py-1 rounded-md bg-accent-soft text-accent border border-accent-border">
            v{prevV} → v{currV}
          </span>
        </div>
      </div>

      {/* ── Summary ── */}
      <div className="mb-6 p-4 rounded-lg bg-accent-soft border border-accent-border">
        <h3 className="text-xs font-bold text-accent uppercase tracking-wider mb-1.5">
          Story Evolution Summary
        </h3>
        <p className="text-sm text-ink leading-relaxed font-medium">
          {narrative_delta.summary}
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-6">
        {/* ── Newly Confirmed Facts ── */}
        {narrative_delta.newly_confirmed.length > 0 && (
          <div className="p-4 rounded-lg bg-positive-soft border border-positive-border">
            <h3 className="text-xs font-bold text-positive uppercase tracking-wider mb-3 flex items-center gap-1.5">
              <span className="text-positive">✓</span> Newly Confirmed Facts ({narrative_delta.newly_confirmed.length})
            </h3>
            <ul className="space-y-3">
              {narrative_delta.newly_confirmed.map((fact, i) => (
                <li key={i} className="text-xs text-ink">
                  <p className="leading-relaxed font-medium">{fact.statement}</p>
                  {fact.source_references && fact.source_references.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {fact.source_references.map(id => {
                        const a = articleById.get(id);
                        return a ? (
                          <a
                            key={id}
                            href={a.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center text-[10px] font-mono text-positive hover:underline bg-surface border border-positive-border px-1.5 py-0.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            Evidence: {a.source}
                          </a>
                        ) : (
                          <span key={id} className="text-[10px] font-mono text-slate">
                            Article #{id}
                          </span>
                        );
                      })}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* ── What Shifted / Changed Claims ── */}
        {narrative_delta.changed_claims.length > 0 && (
          <div className="p-4 rounded-lg bg-developing-soft border border-developing-border">
            <h3 className="text-xs font-bold text-developing uppercase tracking-wider mb-3 flex items-center gap-1.5">
              <span className="text-developing">⇄</span> What Shifted / Evolved ({narrative_delta.changed_claims.length})
            </h3>
            <ul className="space-y-3">
              {narrative_delta.changed_claims.map((claim, i) => (
                <li key={i} className="text-xs text-ink space-y-1.5">
                  <div className="flex items-center gap-2">
                    <ChangeTypeBadge type={claim.change_type} />
                  </div>
                  <div className="pl-2 border-l-2 border-developing-border space-y-1">
                    <p className="text-slate text-[11px] line-through">
                      Previously: {claim.previous_statement}
                    </p>
                    <p className="font-semibold text-ink">
                      Now: {claim.current_statement}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* ── Removed or No Longer Supported ── */}
      {narrative_delta.removed_or_no_longer_supported.length > 0 && (
        <div className="mb-6 p-4 rounded-lg bg-surface-subtle border border-border">
          <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-2">
            Prior Claims No Longer Supported
          </h3>
          <ul className="space-y-1.5">
            {narrative_delta.removed_or_no_longer_supported.map((item, i) => (
              <li key={i} className="text-xs text-charcoal flex items-start gap-2">
                <span className="text-breaking font-mono shrink-0">✕</span>
                <span>{item.statement}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ── Unchanged Core Facts ── */}
      {narrative_delta.unchanged_core.length > 0 && (
        <div className="mb-6">
          <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-2.5">
            Unchanged Story Core (Consistent Across Versions)
          </h3>
          <div className="flex flex-wrap gap-2">
            {narrative_delta.unchanged_core.map((core, i) => (
              <div
                key={i}
                className="px-3 py-1.5 rounded-lg bg-surface-subtle border border-border text-xs text-charcoal"
              >
                {core}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Open Questions ── */}
      {narrative_delta.open_questions.length > 0 && (
        <div>
          <h3 className="text-xs font-bold text-slate uppercase tracking-wider mb-2">
            Open Questions in Latest Reporting
          </h3>
          <ul className="space-y-1.5">
            {narrative_delta.open_questions.map((q, i) => (
              <li key={i} className="text-xs text-charcoal flex items-start gap-2">
                <span className="text-accent font-mono shrink-0">?</span>
                <span>{q}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
