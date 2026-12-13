'use client';

import React, { useState } from 'react';
import { useFollows } from '../lib/followsContext';
import type { FollowTargetType } from '../types';

interface FollowButtonProps {
  targetType: FollowTargetType;
  targetId: string;
  targetName?: string;
  label?: string;
  compact?: boolean;
  className?: string;
}

export function FollowButton({
  targetType,
  targetId,
  targetName,
  label,
  compact = false,
  className = '',
}: FollowButtonProps) {
  const { isFollowing, toggleFollow, isReady } = useFollows();
  const [isPending, setIsPending] = useState(false);
  const [isHovered, setIsHovered] = useState(false);

  if (!targetId) return null;

  const following = isFollowing(targetType, targetId);

  const handleClick = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (isPending) return;

    setIsPending(true);
    try {
      await toggleFollow(targetType, targetId);
    } finally {
      setIsPending(false);
    }
  };

  const defaultText = label ? label : `Follow ${targetType.charAt(0).toUpperCase() + targetType.slice(1)}`;
  const accessibleTarget = targetName?.trim() || (targetType === 'event' ? 'event' : targetId);
  const accessibleLabel = following ? `Unfollow ${accessibleTarget}` : `Follow ${accessibleTarget}`;

  if (compact) {
    return (
      <button
        type="button"
        onClick={handleClick}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        disabled={!isReady || isPending}
        aria-pressed={following}
        aria-label={accessibleLabel}
        className={`inline-flex items-center justify-center font-medium rounded transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 text-xs px-2 py-0.5 ${
          following
            ? isHovered
              ? 'bg-breaking-soft text-breaking border border-breaking-border'
              : 'bg-accent-soft text-accent border border-accent-border'
            : 'bg-surface text-charcoal border border-border hover:border-accent-border hover:text-accent'
        } ${className}`}
      >
        {isPending ? (
          <span className="animate-spin inline-block mr-1">◌</span>
        ) : following ? (
          isHovered ? (
            <span className="mr-1">✕</span>
          ) : (
            <span className="mr-1">✓</span>
          )
        ) : (
          <span className="mr-1">+</span>
        )}
        <span>
          {following ? (isHovered ? 'Unfollow' : 'Following') : 'Follow'}
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      disabled={!isReady || isPending}
      aria-pressed={following}
      aria-label={accessibleLabel}
      className={`inline-flex items-center justify-center font-medium rounded-lg text-sm px-3.5 py-1.5 transition-all shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${
        following
          ? isHovered
            ? 'bg-breaking-soft text-breaking border border-breaking-border'
            : 'bg-accent-soft text-accent border border-accent-border'
          : 'bg-accent-solid text-on-solid hover:bg-accent-solid-hover border border-accent-border hover:shadow'
      } ${className}`}
    >
      {isPending ? (
        <span className="animate-spin inline-block mr-1.5">◌</span>
      ) : following ? (
        isHovered ? (
          <span className="mr-1.5 text-xs">✕</span>
        ) : (
          <span className="mr-1.5 text-xs">✓</span>
        )
      ) : (
        <span className="mr-1.5 text-sm">+</span>
      )}
      <span>
        {following ? (isHovered ? 'Unfollow' : 'Following') : defaultText}
      </span>
    </button>
  );
}
