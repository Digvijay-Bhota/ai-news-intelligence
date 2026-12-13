'use client';

import React from 'react';
import {
  REACTIONS_BY_TYPE,
  type ReactionCountsMap,
  type ReactionId,
  type ReactionTargetType,
} from '../lib/reactions';

interface ReactionRowProps {
  targetType: ReactionTargetType;
  counts?: ReactionCountsMap;
  active?: ReactionId | null;
  pending?: boolean;
  error?: string | null;
  compact?: boolean;
  onReact: (reaction: ReactionId) => void;
}

export function ReactionRow({
  targetType,
  counts = {},
  active = null,
  pending = false,
  error = null,
  compact = false,
  onReact,
}: ReactionRowProps) {
  const options = REACTIONS_BY_TYPE[targetType];
  const groupLabel = targetType === 'story' ? 'Story reactions' : 'Post reactions';

  return (
    <div className={compact ? 'mt-2' : 'mt-4'}>
      <div
        role="group"
        aria-label={groupLabel}
        aria-busy={pending || undefined}
        className="flex flex-wrap items-center gap-1.5"
      >
        {options.map((opt) => {
          const isSelected = active === opt.id;
          const count = counts[opt.id] ?? 0;
          const ariaLabel = count > 0 ? `${opt.label}, ${count}` : opt.label;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={isSelected}
              aria-label={ariaLabel}
              title={opt.label}
              disabled={pending}
              onClick={() => onReact(opt.id)}
              className={[
                'inline-flex items-center gap-1 rounded-full border transition-colors motion-reduce:transition-none',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60',
                compact ? 'px-2 py-0.5 text-xs' : 'px-2.5 py-1 text-sm',
                isSelected
                  ? 'bg-accent-soft border-accent-border text-ink'
                  : 'bg-surface border-divider text-slate hover:border-border hover:text-ink',
              ].join(' ')}
            >
              <span aria-hidden="true" className="leading-none">
                {opt.emoji}
              </span>
              {count > 0 && (
                <span
                  className={[
                    'tabular-nums leading-none text-muted',
                    compact ? 'text-[11px]' : 'text-xs',
                  ].join(' ')}
                >
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {error && (
        <p role="alert" className="mt-1.5 text-xs text-breaking">
          {error}
        </p>
      )}
    </div>
  );
}
