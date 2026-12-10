import type { EventBriefAttempt } from '../types';

export type BriefNoticeTone = 'generating' | 'deferred' | 'failed' | 'stale';

export interface BriefUpdateNotice {
  tone: BriefNoticeTone;
  message: string;
  unincorporatedArticleCount: number;
}

/**
 * Resolves the user-facing status notice for a completed brief when a newer update is
 * in progress, delayed, failed, or when new unincorporated articles exist.
 */
export function getBriefUpdateNotice(
  latestAttempt: EventBriefAttempt | null | undefined,
  isStale: boolean,
  unincorporatedArticleCount: number
): BriefUpdateNotice | null {
  const safeUnincorporated = Math.max(0, unincorporatedArticleCount);

  if (latestAttempt && latestAttempt.status === 'generating') {
    return {
      tone: 'generating',
      message: 'Updating this story — showing the latest available summary.',
      unincorporatedArticleCount: safeUnincorporated,
    };
  }

  if (latestAttempt && latestAttempt.status === 'deferred') {
    return {
      tone: 'deferred',
      message: 'Update delayed — showing the latest available summary.',
      unincorporatedArticleCount: safeUnincorporated,
    };
  }

  if (latestAttempt && latestAttempt.status === 'failed') {
    return {
      tone: 'failed',
      message: 'Update failed — showing the last successful summary.',
      unincorporatedArticleCount: safeUnincorporated,
    };
  }

  if (isStale) {
    return {
      tone: 'stale',
      message: 'This summary was written before the latest reports; the full story lists every source.',
      unincorporatedArticleCount: safeUnincorporated,
    };
  }

  return null;
}

export function formatBriefTimestampUtc(timestampSeconds: number): string {
  const date = new Date(timestampSeconds * 1000);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[date.getUTCMonth()];
  const day = date.getUTCDate();
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${month} ${day}, ${hours}:${minutes} UTC`;
}
