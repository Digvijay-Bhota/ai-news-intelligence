import { describe, it, expect, vi } from 'vitest';
import {
  EVENTS_PRECOMPUTE_D1_STATEMENTS,
  EVENTS_PRECOMPUTE_INTERNAL_CAP,
  EVENTS_BUNDLE_KEY,
  EVENTS_CACHE_TTL_SECONDS,
  eventsFromBundle,
  loadLeadImages,
  PRECOMPUTED_SHAPES,
  attachLeadImages,
  eventsShapeKey,
  filterEventsPayload,
  pickLeadImages,
  precomputeEventsCache,
  selectEvents,
} from '../src/utils/events-cache';
import type { ActiveEventStatRow, EventImageCandidateRow } from '../src/db/client';
import { createMockEnv, createMockKVNamespace } from './setup';

const NOW = 1_800_000_000;
const H = 3600;

function row(id: number, o: Partial<ActiveEventStatRow> = {}): ActiveEventStatRow {
  return {
    id, hash: `h${id}`, title: `Event ${id}`, description: null, severity: 'medium', started_at: 1,
    article_count: 1, source_count: 1, first_published_at: NOW - 100 * H, last_published_at: NOW - 100 * H, ...o,
  };
}

// developing: <24h and >1 article; stale: >=48h; active: the rest (and NULL last_published_at).
const ROWS: ActiveEventStatRow[] = [
  row(1, { last_published_at: NOW - 2 * H, article_count: 3, source_count: 2, severity: 'high' }),   // developing
  row(2, { last_published_at: NOW - 2 * H, article_count: 1, source_count: 1, severity: 'critical' }), // active (1 article)
  row(3, { last_published_at: NOW - 30 * H, article_count: 5, source_count: 3, severity: 'info' }),   // active
  row(4, { last_published_at: NOW - 48 * H, article_count: 9, source_count: 4, severity: 'critical' }), // stale (boundary)
  row(5, { last_published_at: NOW - 60 * H, article_count: 2, source_count: 2, severity: 'low' }),    // stale
  row(6, { last_published_at: null, article_count: 0, source_count: 0, severity: 'warning' }),        // active (NULL)
  row(7, { last_published_at: NOW - 2 * H, article_count: 3, source_count: 2, severity: 'high' }),    // developing, ties with 1
  row(8, { last_published_at: NOW - 3 * H, article_count: 3, source_count: 1, severity: 'critical' }), // developing, single-source
];
const ids = (shape = {}) => selectEvents(ROWS, NOW, shape).items.map((i) => i.id);

describe('selectEvents (mirrors DbClient.getActiveEvents)', () => {
  it('summary counts all active events, whatever the filter', () => {
    const expected = { total: 8, developing: 3, active: 3, stale: 2 };
    expect(selectEvents(ROWS, NOW, {}).summary).toEqual(expected);
    expect(selectEvents(ROWS, NOW, { freshness: 'stale', severity: 'low' }).summary).toEqual(expected);
  });

  it('default priority: developing, then multi-source, then severity, coverage, recency, id desc; stale last', () => {
    // developing: 7,1 (2 sources, high, same count/time → id desc), then 8 (1 source); active: 3 (2+ sources), then 2 (critical) before 6 (warning); stale: 4, 5
    expect(ids()).toEqual([7, 1, 8, 3, 2, 6, 4, 5]);
  });

  it('sort=recent puts NULL last; sort=coverage orders by article count', () => {
    expect(ids({ sort: 'recent' })).toEqual([7, 1, 2, 8, 3, 4, 5, 6]);
    expect(ids({ sort: 'coverage' })).toEqual([4, 3, 7, 1, 8, 5, 2, 6]);
  });

  it('freshness and severity filters', () => {
    expect(ids({ freshness: 'developing' })).toEqual([7, 1, 8]);
    expect(ids({ freshness: 'stale' })).toEqual([4, 5]);
    expect(ids({ freshness: 'active' })).toEqual([3, 2, 6]);
    expect(ids({ severity: 'critical' })).toEqual([8, 2, 4]);
    expect(ids({ freshness: 'stale', sort: 'recent' })).toEqual([4, 5]);
  });

  it('caps the list at 50, adds category and freshness to each item', () => {
    const many = Array.from({ length: 80 }, (_, i) => row(i + 1, { last_published_at: NOW - i * H }));
    const out = selectEvents(many, NOW, {});
    expect(out.items).toHaveLength(50);
    expect(out.summary.total).toBe(80);
    expect(out.items[0]).toHaveProperty('category');
    expect(selectEvents(ROWS, NOW, {}).items.find((i) => i.id === 4)?.freshness).toBe('stale');
  });
});

describe('PRECOMPUTED_SHAPES', () => {
  it('are 18 distinct shapes with distinct keys, default first with the legacy key', () => {
    expect(PRECOMPUTED_SHAPES).toHaveLength(18);
    expect(new Set(PRECOMPUTED_SHAPES.map(eventsShapeKey)).size).toBe(18);
    expect(eventsShapeKey(PRECOMPUTED_SHAPES[0])).toBe('active_events:');
    expect(eventsShapeKey({ sort: 'priority' })).toBe('active_events:');
    expect(PRECOMPUTED_SHAPES.map(eventsShapeKey)).not.toContain(EVENTS_BUNDLE_KEY);
  });
});

const VERGE = 'https://platform.theverge.com/wp-content/uploads/lead.jpg';
const candidate = (o: Partial<EventImageCandidateRow>): EventImageCandidateRow => ({
  event_id: 1, image_url: VERGE, image_credit: 'Jane Doe / The Verge', link: 'https://www.theverge.com/a', source: 'The Verge', ...o,
});
// What EVENT_IMAGE_CANDIDATES_SQL returns: best article first. Event 1 has a valid lead; event 3's
// first candidate is from a source without approved hosts, so its second one wins; event 4's only
// candidate has a host that is not on the list.
const IMAGE_ROWS: EventImageCandidateRow[] = [
  candidate({ event_id: 1 }),
  candidate({ event_id: 3, image_url: 'https://techcrunch.com/x.jpg', image_credit: null, link: 'https://techcrunch.com/x', source: 'TechCrunch' }),
  candidate({ event_id: 3, image_url: 'https://media.thenextweb.com/b.jpg', image_credit: null, link: 'javascript:alert(1)', source: 'The Next Web' }),
  candidate({ event_id: 4, image_url: 'https://evil.example.com/c.jpg', source: 'The Verge' }),
];

function dbWithRows(rows: ActiveEventStatRow[], imageRows: EventImageCandidateRow[] = IMAGE_ROWS, imageError?: Error) {
  const sqls: string[] = [];
  const binds: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      sqls.push(sql);
      const stmt = {
        bind(...params: unknown[]) { binds.push(params); return stmt; },
        all: async () => {
          if (sql.includes('json_each')) {
            if (imageError) throw imageError;
            return { results: imageRows };
          }
          return { results: rows };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
  return { db, sqls, binds };
}

/** A precomputed shape as the route reads it: the default from its key, the others from the bundle. */
async function readShape(cache: KVNamespace, shape: Parameters<typeof eventsShapeKey>[0]) {
  if (eventsShapeKey(shape) === 'active_events:') return JSON.parse((await cache.get('active_events:')) as string);
  return eventsFromBundle(JSON.parse((await cache.get(EVENTS_BUNDLE_KEY)) as string), shape)!;
}

describe('precomputeEventsCache', () => {
  it('uses 2 D1 statements (stats + one batched lead-image query) and 2 24-hour KV puts', async () => {
    const { db, sqls, binds } = dbWithRows(ROWS);
    const cache = createMockKVNamespace();
    const put = vi.spyOn(cache, 'put');
    const res = await precomputeEventsCache(createMockEnv({ DB: db, CACHE: cache }), NOW, 100);
    expect(res).toEqual({ shapes: 18, written: 2, failed: 0, skipped: null });
    expect(EVENTS_PRECOMPUTE_D1_STATEMENTS).toBe(2);
    expect(sqls).toHaveLength(EVENTS_PRECOMPUTE_D1_STATEMENTS);
    // The one image statement gets every listed event id once, as a JSON array (never one query per event or shape).
    expect(binds).toHaveLength(1);
    expect(JSON.parse(binds[0][0] as string).sort((a: number, b: number) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(put.mock.calls.map((c) => c[0])).toEqual(['active_events:', EVENTS_BUNDLE_KEY]);
    for (const call of put.mock.calls) expect(call[2]).toEqual({ expirationTtl: EVENTS_CACHE_TTL_SECONDS });
    expect(EVENTS_CACHE_TTL_SECONDS).toBe(86400);
    const stored = await readShape(cache, { severity: 'critical' });
    expect(stored.items.map((i: { id: number }) => i.id)).toEqual([8, 2, 4]);
    expect(Object.keys(stored).sort()).toEqual(['generated_at', 'items', 'summary']);
    expect(stored.generated_at).toBe(NOW);
  });

  it('puts the lead image, credit and article link on the items of every shape, and nulls elsewhere', async () => {
    const { db } = dbWithRows(ROWS);
    const cache = createMockKVNamespace();
    await precomputeEventsCache(createMockEnv({ DB: db, CACHE: cache }), NOW, 0);
    const imageOf = (items: { id: number }[], id: number) => {
      const { image_url, image_credit, image_link } = items.find((i) => i.id === id) as Record<string, unknown> & { id: number };
      return { image_url, image_credit, image_link };
    };
    for (const shape of PRECOMPUTED_SHAPES) {
      const stored = await readShape(cache, shape);
      for (const item of stored.items) {
        expect(Object.keys(item)).toEqual(expect.arrayContaining(['image_url', 'image_credit', 'image_link']));
      }
      const first = stored.items.find((i: { id: number }) => i.id === 1);
      if (first) expect(imageOf(stored.items, 1)).toEqual({ image_url: VERGE, image_credit: 'Jane Doe / The Verge', image_link: 'https://www.theverge.com/a' });
      const third = stored.items.find((i: { id: number }) => i.id === 3);
      // Second candidate wins; its non-http(s) article link is dropped but the image stays.
      if (third) expect(imageOf(stored.items, 3)).toEqual({ image_url: 'https://media.thenextweb.com/b.jpg', image_credit: null, image_link: null });
      const fourth = stored.items.find((i: { id: number }) => i.id === 4);
      if (fourth) expect(imageOf(stored.items, 4)).toEqual({ image_url: null, image_credit: null, image_link: null });
    }
  });

  it('every shape reads back exactly as it was selected, and the bundle holds each event once', async () => {
    const { db } = dbWithRows(ROWS);
    const cache = createMockKVNamespace();
    const env = createMockEnv({ DB: db, CACHE: cache });
    await precomputeEventsCache(env, NOW, 0);
    const selected = PRECOMPUTED_SHAPES.map((shape) => selectEvents(ROWS, NOW, shape));
    const images = await loadLeadImages(env, selected.flatMap((p) => p.items.map((i) => i.id)));
    for (const [i, shape] of PRECOMPUTED_SHAPES.entries()) {
      const expected = { ...selected[i], items: attachLeadImages(selected[i].items, images) };
      // Compared as JSON text: this is what the route returns, field order included.
      expect(JSON.stringify(await readShape(cache, shape)), eventsShapeKey(shape)).toBe(JSON.stringify(expected));
    }
    const bundle = JSON.parse((await cache.get(EVENTS_BUNDLE_KEY)) as string);
    const ids = bundle.items.map((i: { id: number }) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(bundle.shapes)).toHaveLength(17);
  });

  it('still writes every shape, with null images, when the image statement fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db } = dbWithRows(ROWS, IMAGE_ROWS, new Error('D1 image query failed'));
    const cache = createMockKVNamespace();
    const res = await precomputeEventsCache(createMockEnv({ DB: db, CACHE: cache }), NOW, 0);
    expect(res).toEqual({ shapes: 18, written: 2, failed: 0, skipped: null });
    const stored = JSON.parse((await cache.get('active_events:')) as string);
    expect(stored.items.every((i: { image_url: unknown }) => i.image_url === null)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('events_lead_images_failed');
    warn.mockRestore();
  });

  it('runs no image statement when no event is listed', async () => {
    const { db, sqls } = dbWithRows([]);
    const res = await precomputeEventsCache(createMockEnv({ DB: db, CACHE: createMockKVNamespace() }), NOW, 0);
    expect(res.written).toBe(2);
    expect(sqls).toHaveLength(1);
  });

  it('skips without touching D1 or KV when it would pass the internal cap', async () => {
    const { db, sqls } = dbWithRows(ROWS);
    const cache = createMockKVNamespace();
    const put = vi.spyOn(cache, 'put');
    const env = createMockEnv({ DB: db, CACHE: cache });
    // 2 D1 statements + 2 puts must fit under the cap.
    expect((await precomputeEventsCache(env, NOW, EVENTS_PRECOMPUTE_INTERNAL_CAP - 3)).skipped).toBe('budget');
    expect(sqls).toHaveLength(0);
    expect(put).not.toHaveBeenCalled();
    // Exactly at the cap still runs.
    expect((await precomputeEventsCache(env, NOW, EVENTS_PRECOMPUTE_INTERNAL_CAP - 4)).skipped).toBeNull();
  });

  it('counts failed puts and still writes the rest', async () => {
    const { db } = dbWithRows(ROWS);
    const cache = createMockKVNamespace();
    const real = cache.put.bind(cache) as (k: string, v: string, o?: unknown) => Promise<void>;
    let n = 0;
    vi.spyOn(cache, 'put').mockImplementation(((k: string, v: string, o?: unknown) =>
      ++n % 2 === 0 ? Promise.reject(new Error('KV put limit exceeded')) : real(k, v, o)) as never);
    const res = await precomputeEventsCache(createMockEnv({ DB: db, CACHE: cache }), NOW, 0);
    expect(res).toMatchObject({ written: 1, failed: 1 });
  });

  it('throws on a D1 error (the orchestrator catches it)', async () => {
    const db = { prepare: () => ({ all: async () => { throw new Error('D1 limit'); } }) } as unknown as D1Database;
    await expect(precomputeEventsCache(createMockEnv({ DB: db }), NOW, 0)).rejects.toThrow('D1 limit');
  });
});

describe('pickLeadImages and old cached payloads', () => {
  it('keeps the first valid candidate per event, re-checked against the approved hosts', () => {
    const picked = pickLeadImages([
      candidate({ event_id: 1, image_url: 'https://platform.theverge.com/a.svg' }), // SVG: skipped
      candidate({ event_id: 1, image_url: 'http://platform.theverge.com/b.jpg' }), // not https: skipped
      candidate({ event_id: 1, image_url: 'https://platform.theverge.com/c.jpg', image_credit: '  Photo \n by   Sam ' }),
      candidate({ event_id: 1, image_url: 'https://platform.theverge.com/d.jpg' }), // later candidate is ignored
      candidate({ event_id: 2, image_url: null }),
      candidate({ event_id: 3, source: 'Unknown Source' }),
    ]);
    expect([...picked.keys()]).toEqual([1]);
    expect(picked.get(1)).toEqual({ image_url: 'https://platform.theverge.com/c.jpg', image_credit: 'Photo by Sam', image_link: 'https://www.theverge.com/a' });
  });

  it('serves and filters a payload cached before the image fields existed', () => {
    const old = selectEvents(ROWS, NOW, {});
    expect(old.items[0]).not.toHaveProperty('image_url');
    const filtered = filterEventsPayload(old, { severity: 'critical' }, 0);
    expect(filtered.items.map((i) => i.id)).toEqual([8, 2, 4]);
    expect(filtered.items[0]).not.toHaveProperty('image_url');
    const withImages = attachLeadImages(old.items, new Map([[8, { image_url: VERGE, image_credit: null, image_link: null }]]));
    const derived = filterEventsPayload({ ...old, items: withImages }, { severity: 'critical' }, 0);
    expect(derived.items.map((i) => [i.id, i.image_url ?? null])).toEqual([[8, VERGE], [2, null], [4, null]]);
  });
});
