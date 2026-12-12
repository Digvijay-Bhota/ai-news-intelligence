'use client';
import React, { useState, useEffect } from 'react';

interface Signal {
  type: string;
  content: string;
  evidence_count: number;
  [key: string]: unknown; // Allow for other fields but we won't render them
}

/** An event's community_metrics_snapshots row, as returned by the API. */
interface CommunityMetrics {
  lifetime_posts: number;
  lifetime_participants: number;
  posts_last_24h: number;
  participants_last_24h: number;
  momentum_score: number;
  last_computed_at: number;
}

function getSignalLabel(type: string): string | null {
  switch (type) {
    case 'emerging_theme': return 'Several community members are discussing...';
    case 'common_question': return 'Common question emerging from the community...';
    case 'divergent_view': return 'Divergent views are appearing around...';
    default: return null;
  }
}

export function CommunityPulse({ eventHash }: { eventHash: string }) {
  const [pulse, setPulse] = useState<CommunityMetrics | null>(null);
  const [signals, setSignals] = useState<Signal[]>([]);

  useEffect(() => {
    async function fetchPulse() {
      try {
        const res = await fetch(`/api/v1/events/${eventHash}/community/intelligence`);
        if (res.ok) {
          const data = await res.json();
          setPulse(data.data?.metrics);
          setSignals(data.data?.signals || []);
        }
      } catch {
        // ignore
      }
    }
    fetchPulse();
  }, [eventHash]);

  if (!pulse) return null;
  if (pulse.lifetime_posts === 0 && signals.length === 0) return null;

  const isHighlyActive = pulse.momentum_score > 5;
  const isActive = pulse.momentum_score > 0 && pulse.momentum_score <= 5;

  return (
    <div className="mb-8 p-4 bg-accent-soft rounded-lg border border-accent-border">
      <h3 className="text-sm font-semibold text-accent mb-3 uppercase tracking-wider">Community Pulse</h3>
      <div className="flex space-x-6">
        <div className="flex flex-col">
          <span className="text-2xl font-bold text-ink">{pulse.lifetime_participants || 0}</span>
          <span className="text-sm text-slate">Participants</span>
        </div>
        <div className="flex flex-col">
          <span className="text-2xl font-bold text-ink">{pulse.lifetime_posts || 0}</span>
          <span className="text-sm text-slate">Total posts</span>
        </div>
        <div className="flex flex-col">
          <span className="text-2xl font-bold text-ink">{pulse.posts_last_24h || 0}</span>
          <span className="text-sm text-slate">Posts in last 24h</span>
        </div>
      </div>
      {(isHighlyActive || isActive) && (
        <div className="mt-3 text-sm font-medium text-accent">
          {isHighlyActive ? 'Discussion is highly active ↑' : 'Active discussion ↑'}
        </div>
      )}

      {signals && signals.length > 0 && (
        <div className="mt-6 pt-4 border-t border-accent-border">
          <h4 className="text-xs font-semibold text-accent mb-4 uppercase tracking-wider">Community Intelligence</h4>
          <ul className="space-y-4">
            {signals.map((sig, idx) => {
              const label = getSignalLabel(sig.type);
              if (!label) return null;
              return (
                <li key={idx} className="text-sm">
                  <div className="font-medium text-ink mb-1">{label}</div>
                  <div className="text-charcoal italic">&quot;{sig.content}&quot;</div>
                  {typeof sig.evidence_count === 'number' && sig.evidence_count > 0 && (
                    <div className="mt-1.5 text-xs text-accent font-medium">
                      Based on {sig.evidence_count} posts
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
