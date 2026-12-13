'use client';

import React, { useEffect, useState } from 'react';
import { ReactionRow } from './ReactionRow';
import {
  applyOptimisticReaction,
  fetchReactionBatch,
  reactionTargetKey,
  submitReactionChange,
  type ReactionCountsMap,
  type ReactionId,
} from '../lib/reactions';

export function StoryReactions({ eventHash }: { eventHash: string }) {
  const [trackedHash, setTrackedHash] = useState(eventHash);
  const [counts, setCounts] = useState<ReactionCountsMap>({});
  const [active, setActive] = useState<ReactionId | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (trackedHash !== eventHash) {
    setTrackedHash(eventHash);
    setCounts({});
    setActive(null);
    setPending(false);
    setError(null);
  }

  useEffect(() => {
    let cancelled = false;
    const key = reactionTargetKey('story', eventHash);

    fetchReactionBatch([key])
      .then((batch) => {
        if (cancelled) return;
        const nextMine = batch.mine[key] ?? null;
        const nextCounts: ReactionCountsMap = { ...(batch.counts[key] ?? {}) };
        if (nextMine && (nextCounts[nextMine] ?? 0) === 0) {
          nextCounts[nextMine] = 1;
        }
        setCounts(nextCounts);
        setActive(nextMine);
      })
      .catch(() => {
        // Initial reaction fetch stays silent on failure.
      });

    return () => {
      cancelled = true;
    };
  }, [eventHash]);

  async function handleReact(clicked: ReactionId) {
    if (pending) return;
    const prevCounts = counts;
    const prevActive = active;
    const optimistic = applyOptimisticReaction(prevCounts, prevActive, clicked);

    setCounts(optimistic.counts);
    setActive(optimistic.active);
    setError(null);
    setPending(true);

    try {
      const result = await submitReactionChange('story', eventHash, prevActive, clicked);
      if (!result.ok) {
        setCounts(prevCounts);
        setActive(prevActive);
        setError(result.errorMessage);
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <ReactionRow
      targetType="story"
      counts={counts}
      active={active}
      pending={pending}
      error={error}
      onReact={handleReact}
    />
  );
}
