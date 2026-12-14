/**
 * Browser-side personalization for /foryou. Pure functions only: no storage,
 * no React, no clock (callers pass `now`), so every rule is unit-testable.
 *
 * What it does with the feed the backend already returned:
 *  - learns category and source weights from opens, saves and hides; each
 *    weight decays exponentially with age (HALF_LIFE_DAYS);
 *  - re-orders the feed by backend rank plus a bounded affinity boost;
 *  - keeps about EXPLORE_SHARE of the feed outside the top-weighted
 *    categories, spread through the list, so it never becomes a filter bubble;
 *  - labels each boosted story "Because you read <category>".
 */
import { categoryKey, categoryStyle } from './categories';

export const PROFILE_VERSION = 1;
/** A weight loses half its value every 14 days. */
export const HALF_LIFE_DAYS = 14;
/** About a fifth of the feed is exploratory. */
export const EXPLORE_SHARE = 0.2;
/** Categories with at least this effective weight count as "read"; below it a story gets no label. */
export const LABEL_MIN_WEIGHT = 0.5;
/** How many top-weighted categories the exploratory slots avoid. */
export const TOP_CATEGORY_COUNT = 2;
/** Exploration skips categories the user has pushed below this (several hides). */
const EXPLORE_FLOOR_WEIGHT = -2;

/** How much the learned affinity can move a story relative to its backend rank (0..1 scale). */
const AFFINITY_WEIGHT = 0.8;
/** Sources count for less than the category: a source covers many topics. */
const SOURCE_FACTOR = 0.5;
const MAX_SOURCES_PER_STORY = 3;
const SQUASH_K = 4;
const MAX_WEIGHT = 20;
/** Entries whose effective weight fell below this are dropped. */
const PRUNE_BELOW = 0.05;

/** Size caps keep the stored profile small (well under 20 KB) however long it is used. */
export const MAX_CATEGORIES = 16;
export const MAX_SOURCES = 40;
export const MAX_STORY_HASHES = 100;
const MAX_KEY_LENGTH = 64;

const DAY_MS = 86_400_000;

export type SignalKind = 'open' | 'save' | 'unsave' | 'hide';

/** Per-signal weight change for the story's category and for each of its sources. */
const SIGNAL_DELTAS: Record<SignalKind, { category: number; source: number }> = {
  open: { category: 1, source: 0.5 },
  save: { category: 3, source: 1.5 },
  unsave: { category: -3, source: -1.5 },
  hide: { category: -2, source: -3 },
};

/** A weight `w` as of time `t` (ms since epoch); it decays from there. */
export interface Affinity {
  w: number;
  t: number;
}

export interface ForYouProfile {
  v: typeof PROFILE_VERSION;
  categories: Record<string, Affinity>;
  sources: Record<string, Affinity>;
  /** Event hashes, oldest first. */
  saved: string[];
  hidden: string[];
}

/** The part of a feed item the ranking needs. */
export interface RankableItem {
  hash: string;
  category?: string | null;
  sources?: string[];
}

export interface RankedEntry<T extends RankableItem> {
  item: T;
  /** "Because you read AI" / "Something different", or null when there is nothing honest to say. */
  label: string | null;
  exploratory: boolean;
}

export function emptyProfile(): ForYouProfile {
  return { v: PROFILE_VERSION, categories: {}, sources: {}, saved: [], hidden: [] };
}

/** No taps recorded (or all of them decayed away): the feed is the backend's own ranking. */
export function isColdStart(profile: ForYouProfile): boolean {
  return (
    Object.keys(profile.categories).length === 0 &&
    Object.keys(profile.sources).length === 0 &&
    profile.saved.length === 0 &&
    profile.hidden.length === 0
  );
}

/** The weight at `now`. A timestamp in the future (clock change, bad data) never inflates it. */
export function effectiveWeight(a: Affinity | undefined, now: number): number {
  if (!a) return 0;
  const ageDays = Math.max(0, now - a.t) / DAY_MS;
  return a.w * Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
}

function sourceKey(name: string): string {
  return name.trim().toLowerCase().slice(0, MAX_KEY_LENGTH);
}

function storySources(item: RankableItem): string[] {
  const keys = (item.sources ?? [])
    .filter((s): s is string => typeof s === 'string')
    .map(sourceKey)
    .filter(Boolean);
  return Array.from(new Set(keys)).slice(0, MAX_SOURCES_PER_STORY);
}

function bump(map: Record<string, Affinity>, key: string, delta: number, now: number): void {
  const w = effectiveWeight(map[key], now) + delta;
  map[key] = { w: Math.max(-MAX_WEIGHT, Math.min(MAX_WEIGHT, w)), t: now };
}

function topUp(list: string[], hash: string): string[] {
  return [...list.filter(h => h !== hash), hash];
}

/** Returns a new profile with the signal applied; the input is not changed. */
export function recordSignal(
  profile: ForYouProfile,
  kind: SignalKind,
  item: RankableItem,
  now: number,
): ForYouProfile {
  const delta = SIGNAL_DELTAS[kind];
  const categories = { ...profile.categories };
  const sources = { ...profile.sources };
  bump(categories, categoryKey(item.category), delta.category, now);
  for (const s of storySources(item)) bump(sources, s, delta.source, now);

  let saved = profile.saved;
  let hidden = profile.hidden;
  if (kind === 'save') saved = topUp(saved, item.hash);
  if (kind === 'unsave') saved = saved.filter(h => h !== item.hash);
  if (kind === 'hide') {
    hidden = topUp(hidden, item.hash);
    saved = saved.filter(h => h !== item.hash);
  }
  return capProfile({ v: PROFILE_VERSION, categories, sources, saved, hidden }, now);
}

function strongest(map: Record<string, Affinity>, limit: number, now: number): Record<string, Affinity> {
  const kept = Object.entries(map)
    .map(([key, a]) => ({ key, a, mag: Math.abs(effectiveWeight(a, now)) }))
    .filter(e => e.mag >= PRUNE_BELOW)
    .sort((x, y) => y.mag - x.mag)
    .slice(0, limit);
  const out: Record<string, Affinity> = {};
  for (const e of kept) out[e.key] = e.a;
  return out;
}

/** Enforces the size caps: drops faded and weakest entries, keeps the newest story hashes. */
export function capProfile(profile: ForYouProfile, now: number): ForYouProfile {
  return {
    v: PROFILE_VERSION,
    categories: strongest(profile.categories, MAX_CATEGORIES, now),
    sources: strongest(profile.sources, MAX_SOURCES, now),
    saved: profile.saved.slice(-MAX_STORY_HASHES),
    hidden: profile.hidden.slice(-MAX_STORY_HASHES),
  };
}

function cleanAffinities(raw: unknown): Record<string, Affinity> {
  const out: Record<string, Affinity> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const { w, t } = value as { w?: unknown; t?: unknown };
    if (typeof w !== 'number' || typeof t !== 'number' || !Number.isFinite(w) || !Number.isFinite(t)) continue;
    out[key.slice(0, MAX_KEY_LENGTH)] = { w: Math.max(-MAX_WEIGHT, Math.min(MAX_WEIGHT, w)), t };
  }
  return out;
}

function cleanHashes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const hashes = raw
    .filter((h): h is string => typeof h === 'string' && h.length > 0)
    .map(h => h.slice(0, MAX_KEY_LENGTH));
  return Array.from(new Set(hashes));
}

/** Turns whatever is in storage into a valid, capped profile; anything unusable becomes an empty one. */
export function parseProfile(raw: string | null | undefined, now: number): ForYouProfile {
  if (!raw) return emptyProfile();
  try {
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return emptyProfile();
    const obj = data as Record<string, unknown>;
    if (obj.v !== PROFILE_VERSION) return emptyProfile();
    return capProfile(
      {
        v: PROFILE_VERSION,
        categories: cleanAffinities(obj.categories),
        sources: cleanAffinities(obj.sources),
        saved: cleanHashes(obj.saved),
        hidden: cleanHashes(obj.hidden),
      },
      now,
    );
  } catch {
    return emptyProfile();
  }
}

export function serializeProfile(profile: ForYouProfile): string {
  return JSON.stringify(profile);
}

/** How many of `n` stories are exploratory: about EXPLORE_SHARE, at least one once there are 4 stories. */
export function exploreCount(n: number): number {
  return n < 4 ? 0 : Math.max(1, Math.round(n * EXPLORE_SHARE));
}

function squash(x: number): number {
  return x / (Math.abs(x) + SQUASH_K);
}

/** The categories exploration steers away from: the strongest few the user has read. */
function topCategories(profile: ForYouProfile, now: number): Set<string> {
  return new Set(
    Object.entries(profile.categories)
      .map(([key, a]) => ({ key, w: effectiveWeight(a, now) }))
      .filter(e => e.w >= LABEL_MIN_WEIGHT)
      .sort((a, b) => b.w - a.w)
      .slice(0, TOP_CATEGORY_COUNT)
      .map(e => e.key),
  );
}

/**
 * Orders `items` (already in the backend's rank order) for this browser.
 * Hidden stories are dropped. A cold profile returns the input order untouched.
 */
export function rankForYou<T extends RankableItem>(
  items: readonly T[],
  profile: ForYouProfile,
  now: number,
): RankedEntry<T>[] {
  const hidden = new Set(profile.hidden);
  const visible = items.filter(item => !hidden.has(item.hash));
  if (isColdStart(profile)) return visible.map(item => ({ item, label: null, exploratory: false }));

  const n = visible.length;
  const top = topCategories(profile, now);
  const scored = visible.map((item, index) => {
    const cat = categoryKey(item.category);
    const sourceWeight = storySources(item).reduce((sum, s) => sum + effectiveWeight(profile.sources[s], now), 0);
    const affinity = effectiveWeight(profile.categories[cat], now) + SOURCE_FACTOR * sourceWeight;
    return { item, index, cat, score: (n - index) / n + AFFINITY_WEIGHT * squash(affinity) };
  });

  // Exploratory picks: the best-ranked stories outside the top categories,
  // different categories first. With no top category there is no bubble to break.
  const explore: typeof scored = [];
  if (top.size > 0) {
    const want = exploreCount(n);
    const eligible = scored.filter(
      s => !top.has(s.cat) && effectiveWeight(profile.categories[s.cat], now) > EXPLORE_FLOOR_WEIGHT,
    );
    const usedCategories = new Set<string>();
    for (const s of eligible) {
      if (explore.length >= want) break;
      if (!usedCategories.has(s.cat)) {
        usedCategories.add(s.cat);
        explore.push(s);
      }
    }
    for (const s of eligible) {
      if (explore.length >= want) break;
      if (!explore.includes(s)) explore.push(s);
    }
  }

  const picked = new Set(explore);
  const ranked = scored
    .filter(s => !picked.has(s))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  explore.sort((a, b) => a.index - b.index);

  // Spread the exploratory stories evenly; the lead story is always a ranked one.
  const slots = new Set(explore.map((_, k) => Math.floor(((k + 1) * n) / (explore.length + 1))));
  const out: RankedEntry<T>[] = [];
  let r = 0;
  let e = 0;
  for (let pos = 0; pos < n; pos++) {
    if (slots.has(pos) && e < explore.length) {
      out.push({ item: explore[e++].item, label: 'Something different', exploratory: true });
    } else {
      const s = ranked[r++];
      const w = effectiveWeight(profile.categories[s.cat], now);
      out.push({
        item: s.item,
        label: w >= LABEL_MIN_WEIGHT ? `Because you read ${categoryStyle(s.item.category).label}` : null,
        exploratory: false,
      });
    }
  }
  return out;
}
