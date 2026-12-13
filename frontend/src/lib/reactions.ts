export type ReactionTargetType = 'story' | 'post';

export type StoryReactionId = 'insightful' | 'important' | 'watching' | 'skeptical';
export type PostReactionId = 'like' | 'dislike';
export type ReactionId = StoryReactionId | PostReactionId;

export interface ReactionOption {
  readonly id: ReactionId;
  readonly emoji: string;
  readonly label: string;
}

export const STORY_REACTIONS: readonly ReactionOption[] = [
  { id: 'insightful', emoji: '💡', label: 'Insightful' },
  { id: 'important', emoji: '📌', label: 'Important' },
  { id: 'watching', emoji: '👀', label: 'Watching' },
  { id: 'skeptical', emoji: '🤔', label: 'Skeptical' },
];

export const POST_REACTIONS: readonly ReactionOption[] = [
  { id: 'like', emoji: '👍', label: 'Like' },
  { id: 'dislike', emoji: '👎', label: 'Dislike' },
];

export const REACTIONS_BY_TYPE: Record<ReactionTargetType, readonly ReactionOption[]> = {
  story: STORY_REACTIONS,
  post: POST_REACTIONS,
};

export type ReactionCountsMap = Record<string, number>;

export const MAX_REACTION_TARGETS_PER_QUERY = 50;

export function reactionTargetKey(type: ReactionTargetType, id: string): string {
  return `${type}:${id}`;
}

/**
 * Applies a visitor reaction click optimistically to the local counts and active
 * reaction so cached KV counts update immediately on screen.
 */
export function applyOptimisticReaction(
  prevCounts: ReactionCountsMap,
  prevActive: ReactionId | null,
  clicked: ReactionId,
): { counts: ReactionCountsMap; active: ReactionId | null } {
  const counts: ReactionCountsMap = { ...prevCounts };
  if (prevActive === clicked) {
    counts[clicked] = Math.max(0, (counts[clicked] ?? 0) - 1);
    return { counts, active: null };
  }
  if (prevActive) {
    counts[prevActive] = Math.max(0, (counts[prevActive] ?? 0) - 1);
  }
  counts[clicked] = (counts[clicked] ?? 0) + 1;
  return { counts, active: clicked };
}

export function chunkTargets(targets: readonly string[], size = MAX_REACTION_TARGETS_PER_QUERY): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < targets.length; i += size) {
    chunks.push(targets.slice(i, i + size));
  }
  return chunks;
}

export async function fetchReactionBatch(
  targets: readonly string[],
): Promise<{ counts: Record<string, ReactionCountsMap>; mine: Record<string, ReactionId> }> {
  const counts: Record<string, ReactionCountsMap> = {};
  const mine: Record<string, ReactionId> = {};
  if (targets.length === 0) return { counts, mine };

  for (const chunk of chunkTargets(targets)) {
    const query = encodeURIComponent(chunk.join(','));
    const [countsRes, mineRes] = await Promise.all([
      fetch(`/api/reactions/counts?targets=${query}`).catch(() => null),
      fetch(`/api/reactions/mine?targets=${query}`).catch(() => null),
    ]);
    if (countsRes?.ok) {
      const json = (await countsRes.json().catch(() => null)) as {
        success?: boolean;
        data?: { counts?: Record<string, ReactionCountsMap> };
      } | null;
      if (json?.success && json.data?.counts && typeof json.data.counts === 'object') {
        Object.assign(counts, json.data.counts);
      }
    }
    if (mineRes?.ok) {
      const json = (await mineRes.json().catch(() => null)) as {
        success?: boolean;
        data?: { reactions?: Record<string, ReactionId> };
      } | null;
      if (json?.success && json.data?.reactions && typeof json.data.reactions === 'object') {
        Object.assign(mine, json.data.reactions);
      }
    }
  }
  return { counts, mine };
}

export interface MutationResult {
  ok: boolean;
  errorMessage: string | null;
}

export async function submitReactionChange(
  targetType: ReactionTargetType,
  targetId: string,
  prevActive: ReactionId | null,
  clicked: ReactionId,
): Promise<MutationResult> {
  const isRemove = prevActive === clicked;
  try {
    const res = await fetch('/api/reactions', {
      method: isRemove ? 'DELETE' : 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        isRemove
          ? { target_type: targetType, target_id: targetId }
          : { target_type: targetType, target_id: targetId, reaction: clicked },
      ),
    });
    if (res.ok) return { ok: true, errorMessage: null };
    if (res.status === 429) {
      return { ok: false, errorMessage: 'Too many reactions right now. Please try again later.' };
    }
    return { ok: false, errorMessage: 'Could not save reaction.' };
  } catch {
    return { ok: false, errorMessage: 'Network error. Please try again.' };
  }
}
