/**
 * foryouRanking: the pure browser-side personalization rules behind /foryou.
 */
import { describe, it, expect } from 'vitest';
import {
  HALF_LIFE_DAYS,
  MAX_CATEGORIES,
  MAX_SOURCES,
  MAX_STORY_HASHES,
  capProfile,
  effectiveWeight,
  emptyProfile,
  exploreCount,
  isColdStart,
  parseProfile,
  rankForYou,
  recordSignal,
  serializeProfile,
  type ForYouProfile,
  type RankableItem,
} from '../src/lib/foryouRanking';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 14, 12);

function story(hash: string, category: string, sources: string[] = ['Wire']): RankableItem {
  return { hash, category, sources };
}

/** `n` stories in backend order, cycling through the given categories. */
function feed(n: number, categories: string[]): RankableItem[] {
  return Array.from({ length: n }, (_, i) => story(`h${i}`, categories[i % categories.length], [`Src${i % 5}`]));
}

function learn(profile: ForYouProfile, kind: Parameters<typeof recordSignal>[1], item: RankableItem, times = 1, at = NOW) {
  let p = profile;
  for (let i = 0; i < times; i++) p = recordSignal(p, kind, item, at);
  return p;
}

describe('effectiveWeight', () => {
  it('halves after one half-life and keeps halving', () => {
    const a = { w: 4, t: NOW };
    expect(effectiveWeight(a, NOW)).toBeCloseTo(4);
    expect(effectiveWeight(a, NOW + HALF_LIFE_DAYS * DAY)).toBeCloseTo(2);
    expect(effectiveWeight(a, NOW + 2 * HALF_LIFE_DAYS * DAY)).toBeCloseTo(1);
  });

  it('never inflates a timestamp in the future', () => {
    expect(effectiveWeight({ w: 3, t: NOW + 365 * DAY }, NOW)).toBe(3);
  });

  it('is zero when there is no entry', () => {
    expect(effectiveWeight(undefined, NOW)).toBe(0);
  });
});

describe('recordSignal', () => {
  it('opens, saves and hides move category and source weights in the right direction', () => {
    const ai = story('a1', 'ai', ['Wire']);
    const opened = recordSignal(emptyProfile(), 'open', ai, NOW);
    expect(opened.categories.ai.w).toBe(1);
    expect(opened.sources.wire.w).toBe(0.5);
    const saved = recordSignal(opened, 'save', ai, NOW);
    expect(saved.categories.ai.w).toBe(4);
    expect(saved.saved).toEqual(['a1']);
    const hidden = recordSignal(saved, 'hide', ai, NOW);
    expect(hidden.categories.ai.w).toBe(2);
    expect(hidden.sources.wire.w).toBeLessThan(saved.sources.wire.w);
    expect(hidden.hidden).toEqual(['a1']);
    expect(hidden.saved).toEqual([]);
  });

  it('decays the old weight before adding the new one', () => {
    const ai = story('a1', 'ai');
    const first = recordSignal(emptyProfile(), 'open', ai, NOW);
    const later = recordSignal(first, 'open', ai, NOW + HALF_LIFE_DAYS * DAY);
    expect(later.categories.ai.w).toBeCloseTo(1.5);
  });

  it('does not change the profile it was given', () => {
    const before = emptyProfile();
    recordSignal(before, 'save', story('a1', 'ai'), NOW);
    expect(before).toEqual(emptyProfile());
  });

  it('unsave reverses a save, and a save then unsave leaves a cold profile', () => {
    const ai = story('a1', 'ai');
    const p = learn(emptyProfile(), 'save', ai);
    expect(isColdStart(p)).toBe(false);
    expect(isColdStart(recordSignal(p, 'unsave', ai, NOW))).toBe(true);
  });

  it('bounds a weight however many times it is hit', () => {
    const p = learn(emptyProfile(), 'save', story('a1', 'ai'), 100);
    expect(p.categories.ai.w).toBeLessThanOrEqual(20);
  });

  it('uses at most three sources and a lower-cased key', () => {
    const p = recordSignal(emptyProfile(), 'open', story('a1', 'ai', ['The Verge', 'Wire', 'Ars', 'Extra']), NOW);
    expect(Object.keys(p.sources).sort()).toEqual(['ars', 'the verge', 'wire']);
  });
});

describe('rankForYou', () => {
  it('cold start returns the backend order with no labels and nothing exploratory', () => {
    const items = feed(12, ['ai', 'security', 'policy']);
    const out = rankForYou(items, emptyProfile(), NOW);
    expect(out.map(e => e.item.hash)).toEqual(items.map(i => i.hash));
    expect(out.every(e => e.label === null && !e.exploratory)).toBe(true);
  });

  it('moves stories from a read category up and labels them "Because you read <category>"', () => {
    const items = [story('b0', 'business'), story('a1', 'ai'), story('p2', 'policy'), story('a3', 'ai'), story('s4', 'security')];
    const profile = learn(emptyProfile(), 'save', items[1], 2);
    const out = rankForYou(items, profile, NOW);
    expect(out[0].item.hash).toBe('a1');
    expect(out[0].label).toBe('Because you read AI');
    const labelled = out.filter(e => e.label?.startsWith('Because you read'));
    expect(labelled.every(e => e.item.category === 'ai')).toBe(true);
  });

  it('keeps about 20% of the feed exploratory: outside the top categories, spread out, never the lead', () => {
    const items = feed(20, ['ai', 'ai', 'ai', 'security', 'policy', 'business']);
    let profile = learn(emptyProfile(), 'open', items[0], 6);
    profile = learn(profile, 'open', items[3], 4);
    const out = rankForYou(items, profile, NOW);
    expect(out).toHaveLength(20);
    const explore = out.map((e, i) => ({ e, i })).filter(x => x.e.exploratory);
    expect(explore).toHaveLength(exploreCount(20));
    expect(explore).toHaveLength(4);
    for (const { e, i } of explore) {
      expect(['ai', 'security']).not.toContain(e.item.category);
      expect(e.label).toBe('Something different');
      expect(i).toBeGreaterThan(0);
    }
    const positions = explore.map(x => x.i);
    for (let k = 1; k < positions.length; k++) expect(positions[k] - positions[k - 1]).toBeGreaterThanOrEqual(3);
    // Same set of stories, none lost or duplicated.
    expect(new Set(out.map(e => e.item.hash)).size).toBe(20);
  });

  it('prefers different categories for the exploratory slots', () => {
    const items = feed(20, ['ai', 'ai', 'ai', 'ai', 'policy', 'business', 'science', 'gaming']);
    const profile = learn(emptyProfile(), 'save', items[0], 2);
    const cats = rankForYou(items, profile, NOW)
      .filter(e => e.exploratory)
      .map(e => e.item.category);
    expect(new Set(cats).size).toBe(cats.length);
  });

  it('has nothing to break out of when every story is in a top category', () => {
    const items = feed(10, ['ai']);
    const out = rankForYou(items, learn(emptyProfile(), 'open', items[0], 3), NOW);
    expect(out.some(e => e.exploratory)).toBe(false);
    expect(out).toHaveLength(10);
  });

  it('does not push categories the reader hid several stories from into the exploratory slots', () => {
    const items = [...feed(12, ['ai']), story('g1', 'gaming'), story('g2', 'gaming'), story('g3', 'gaming'), story('b1', 'business')];
    let profile = learn(emptyProfile(), 'save', items[0], 2);
    profile = learn(profile, 'hide', story('gx', 'gaming'), 2);
    const out = rankForYou(items, profile, NOW);
    expect(out.filter(e => e.exploratory).every(e => e.item.category !== 'gaming')).toBe(true);
  });

  it('drops hidden stories', () => {
    const items = feed(8, ['ai', 'policy']);
    const profile = learn(emptyProfile(), 'hide', items[2]);
    const out = rankForYou(items, profile, NOW);
    expect(out.map(e => e.item.hash)).not.toContain('h2');
    expect(out).toHaveLength(7);
  });

  it('forgets: the same taps rank and label less as they age', () => {
    const items = [story('b0', 'business'), story('a1', 'ai'), story('p2', 'policy'), story('p3', 'policy')];
    const profile = learn(emptyProfile(), 'save', items[1], 2);
    const fresh = rankForYou(items, profile, NOW);
    expect(fresh[0].item.hash).toBe('a1');
    const stale = rankForYou(items, profile, NOW + 90 * DAY);
    expect(stale.map(e => e.item.hash)).toEqual(['b0', 'a1', 'p2', 'p3']);
    expect(stale.every(e => e.label === null)).toBe(true);
  });

  it('is deterministic', () => {
    const items = feed(20, ['ai', 'security', 'policy', 'business']);
    const profile = learn(emptyProfile(), 'open', items[0], 3);
    expect(rankForYou(items, profile, NOW)).toEqual(rankForYou(items, profile, NOW));
  });

  it('copes with stories that have no category or sources', () => {
    const items: RankableItem[] = [{ hash: 'x1' }, { hash: 'x2', category: null, sources: [] }, story('a1', 'ai'), story('a2', 'ai')];
    const out = rankForYou(items, learn(emptyProfile(), 'open', items[2], 2), NOW);
    expect(out).toHaveLength(4);
  });
});

describe('exploreCount', () => {
  it('is about a fifth, and zero for tiny feeds', () => {
    expect([0, 3].map(exploreCount)).toEqual([0, 0]);
    expect([4, 5, 7].map(exploreCount)).toEqual([1, 1, 1]);
    expect([8, 10, 20].map(exploreCount)).toEqual([2, 2, 4]);
  });
});

describe('profile storage format', () => {
  it('round-trips through serialize and parse', () => {
    const p = learn(learn(emptyProfile(), 'save', story('a1', 'ai')), 'hide', story('b1', 'business'));
    expect(parseProfile(serializeProfile(p), NOW)).toEqual(p);
  });

  it.each([
    ['null', null],
    ['empty string', ''],
    ['not JSON', '{not json'],
    ['an array', '[]'],
    ['a string', '"hello"'],
    ['a number', '42'],
    ['an unknown version', '{"v":2,"categories":{}}'],
    ['a missing version', '{"categories":{"ai":{"w":1,"t":1}}}'],
  ])('reads %s as an empty profile', (_name, raw) => {
    expect(parseProfile(raw, NOW)).toEqual(emptyProfile());
  });

  it('drops malformed entries and keeps the good ones', () => {
    const raw = JSON.stringify({
      v: 1,
      categories: { ai: { w: 2, t: NOW }, bad: { w: 'x', t: 1 }, worse: 7, nul: null },
      sources: 'nope',
      saved: ['s1', 5, null, 's1', ''],
      hidden: 'h',
    });
    const p = parseProfile(raw, NOW);
    expect(Object.keys(p.categories)).toEqual(['ai']);
    expect(p.sources).toEqual({});
    expect(p.saved).toEqual(['s1']);
    expect(p.hidden).toEqual([]);
  });

  it('rejects infinite weights and clamps huge ones', () => {
    const p = parseProfile('{"v":1,"categories":{"inf":{"w":1e999,"t":1},"big":{"w":1e9,"t":' + NOW + '}}}', NOW);
    expect(Object.keys(p.categories)).toEqual(['big']);
    expect(p.categories.big.w).toBe(20);
  });
});

describe('profile size cap', () => {
  it('stays small however many sources and stories are recorded', () => {
    let p = emptyProfile();
    for (let i = 0; i < 400; i++) {
      p = recordSignal(p, i % 2 ? 'hide' : 'save', story(`${'h'.repeat(60)}${i}`, 'ai', [`Source number ${i} with a fairly long name that goes on`]), NOW + i);
    }
    expect(Object.keys(p.sources).length).toBeLessThanOrEqual(MAX_SOURCES);
    expect(Object.keys(p.categories).length).toBeLessThanOrEqual(MAX_CATEGORIES);
    expect(p.saved.length).toBeLessThanOrEqual(MAX_STORY_HASHES);
    expect(p.hidden.length).toBeLessThanOrEqual(MAX_STORY_HASHES);
    expect(serializeProfile(p).length).toBeLessThan(20_000);
  });

  it('keeps the newest hashes and the strongest sources', () => {
    const big: ForYouProfile = {
      ...emptyProfile(),
      hidden: Array.from({ length: 300 }, (_, i) => `h${i}`),
      sources: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`s${i}`, { w: i + 1, t: NOW }])),
    };
    const capped = capProfile(big, NOW);
    expect(capped.hidden[capped.hidden.length - 1]).toBe('h299');
    expect(capped.hidden).toHaveLength(MAX_STORY_HASHES);
    expect(capped.sources.s199).toBeDefined();
    expect(capped.sources.s0).toBeUndefined();
  });

  it('trims an oversized stored profile on read', () => {
    const hashes = Array.from({ length: 5000 }, (_, i) => `h${i}`);
    const raw = JSON.stringify({ ...emptyProfile(), hidden: hashes, saved: hashes });
    const p = parseProfile(raw, NOW);
    expect(p.hidden).toHaveLength(MAX_STORY_HASHES);
    expect(p.saved).toHaveLength(MAX_STORY_HASHES);
  });
});
