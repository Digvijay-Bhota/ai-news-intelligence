/// <reference types="vite/client" />
/**
 * Batched dedupe lookups and the per-run D1 query counter, against a real local
 * D1 binding (Miniflare).
 *
 * Equivalence: `oldIngest` below is a verbatim copy of the per-item ingest loop
 * this change replaced (origin/main 876bc19, fetcher.ts). From identical seeded
 * databases, the old loop and the new fetchAndIngest must leave identical
 * articles_raw and dedup_hashes tables and report identical counts, including
 * legacy-identity and XML-title ("entity-title superset") matches, duplicates
 * inside one feed, and IN-lists longer than one chunk.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see source-initialization.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { fetchAndIngest, parseRss, type IngestedArticle, type LegacyArticleIdentity } from '../src/tasks/fetcher';
import { generateArticleHash } from '../src/tasks/normalization';
import { extractArticleImageFields } from '../src/utils/article-image';
import { DbClient, D1_IN_LIST_CHUNK_SIZE } from '../src/db/client';
import { countedD1, createD1QueryCounter, runWithD1QueryCounter } from '../src/db/query-counter';
import { runPipeline } from '../src/tasks/orchestrator';
import * as processorModule from '../src/tasks/processor';
import { createMockEnv } from './setup';
import type { Source } from '../src/types';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;
const FEED = 'https://feeds.example.test/dedupe.xml';

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

// ─── The replaced code, verbatim (only `db` is passed in instead of created) ──
async function oldIngest(db: DbClient, source: Source, articles: IngestedArticle[]) {
  let ingested = 0;

  for (const article of articles) {
    const hash = await generateArticleHash(article.title, article.url);
    const existingHash = await db.getDedupHash(hash);
    if (existingHash) continue;

    // An edited title changes the hash but keeps the guid; external_id is unique.
    if (await db.getArticleByExternalId(article.external_id)) continue;

    if (
      (article.legacy || article.xml_title) &&
      await oldIsLegacyDuplicate(db, article.legacy, article.xml_title, article.url, article.external_id, hash)
    ) continue;

    // Never throws: no eligible image (or any extraction error) means null fields.
    const image = extractArticleImageFields(article.raw_content, source.name);

    const newArticle = await db.createArticle({
      external_id: article.external_id,
      source_id: source.id,
      title: article.title,
      summary: article.summary,
      url: article.url,
      raw_content: article.raw_content,
      published_at: article.published_at,
      language: 'en',
      status: 'pending',
      image_url: image.image_url,
      image_credit: image.image_credit,
    });

    await db.createDedupHash(hash, newArticle.id);
    ingested++;
  }

  const published = articles.map(a => a.published_at).filter((t): t is number => t !== null);
  return {
    parsed: articles.length,
    inserted: ingested,
    held_back: 0, // the pre-batch loop had no per-run cap; these feeds stay under it
    newest_published_at: published.length > 0 ? Math.max(...published) : null,
  };
}

async function oldIsLegacyDuplicate(
  db: DbClient,
  legacy: LegacyArticleIdentity | undefined,
  xmlTitle: string | undefined,
  url: string,
  externalId: string,
  hash: string,
): Promise<boolean> {
  let legacyHash: string | null = null;
  if (legacy) {
    if (legacy.external_id !== externalId && await db.getArticleByExternalId(legacy.external_id)) return true;
    legacyHash = await generateArticleHash(legacy.title, legacy.url);
    if (legacyHash !== hash && await db.getDedupHash(legacyHash)) return true;
  }
  if (xmlTitle) {
    const xmlHash = await generateArticleHash(xmlTitle, url);
    if (xmlHash !== hash && xmlHash !== legacyHash && await db.getDedupHash(xmlHash)) return true;
  }
  return false;
}
// ──────────────────────────────────────────────────────────────────────────

/** Items covering every dedupe path: plain, XML-entity legacy identity, CDATA HTML-entity titles, both, in-feed duplicates, link-only. */
function richItems(prefix: string): string[] {
  return [
    `<item><title>${prefix} plain story</title><link>https://n.test/${prefix}/1</link><guid>${prefix}-g1</guid></item>`,
    `<item><title>${prefix} A &amp; B</title><link>https://n.test/${prefix}/2?x=1&amp;y=2</link><guid>https://n.test/${prefix}/2?x=1&amp;y=2</guid></item>`,
    `<item><title><![CDATA[${prefix} Verge&#8217;s &#8216;deal&#8217; &#038; more]]></title><link>https://n.test/${prefix}/3</link><guid>${prefix}-g3</guid></item>`,
    `<item><title>${prefix} Tom &amp;#8217;s &amp;amp; Jerry</title><link>https://n.test/${prefix}/4?a=1&amp;b=2</link><guid>${prefix}-g4&amp;x</guid></item>`,
    // Same title and link as item 1, different guid: same hash, so the second is a duplicate in the same feed.
    `<item><title>${prefix} plain story</title><link>https://n.test/${prefix}/1</link><guid>${prefix}-g5</guid></item>`,
    `<item><title>${prefix} link only &amp; entity</title><link>https://n.test/${prefix}/6?q=1&amp;r=2</link></item>`,
    `<item><title>${prefix} fresh</title><link>https://n.test/${prefix}/7</link><guid>${prefix}-g7</guid></item>`,
    // CDATA HTML entities (XML-only title differs) and no guid with an escaped link (legacy external_id differs).
    `<item><title><![CDATA[${prefix} R&#038;D &#8220;lab&#8221;]]></title><link>https://n.test/${prefix}/8?u=1&amp;v=2</link></item>`,
  ];
}

const rss = (items: string[]) => `<rss version="2.0"><channel>${items.join('')}</channel></rss>`;

type SeedMode = 'none' | 'hash' | 'external_id' | 'legacy_external_id' | 'legacy_hash' | 'xml_hash';
const MODES: SeedMode[] = ['none', 'hash', 'external_id', 'legacy_external_id', 'legacy_hash', 'xml_hash'];

/** Deterministic PRNG (mulberry32). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let seedRowCounter = 0;
async function seedRow(sourceId: number, externalId: string, title: string, url: string, hash: string | null): Promise<void> {
  // Items that share a hash or an external_id may seed the same key twice: keep the first.
  const row = await DB.prepare(
    `INSERT OR IGNORE INTO articles_raw (external_id, source_id, title, url, status) VALUES (?1, ?2, ?3, ?4, 'processed') RETURNING id`
  ).bind(externalId, sourceId, title, url).first<{ id: number }>();
  if (hash !== null && row) {
    await DB.prepare(`INSERT OR IGNORE INTO dedup_hashes (hash, article_raw_id, hash_type) VALUES (?1, ?2, 'content')`).bind(hash, row.id).run();
  }
}

/** Stores, for each parsed item, the previously stored form chosen by `modes`. */
async function seed(sourceId: number, articles: IngestedArticle[], modes: SeedMode[]): Promise<void> {
  for (let i = 0; i < articles.length; i++) {
    const a = articles[i];
    const n = ++seedRowCounter;
    switch (modes[i]) {
      case 'hash':
        await seedRow(sourceId, `seed-${n}`, a.title, a.url, await generateArticleHash(a.title, a.url));
        break;
      case 'external_id': // edited title: same guid, different hash
        await seedRow(sourceId, a.external_id, `${a.title} (old headline)`, a.url, await generateArticleHash(`${a.title} (old headline)`, a.url));
        break;
      case 'legacy_external_id':
        if (a.legacy) await seedRow(sourceId, a.legacy.external_id, a.legacy.title, a.legacy.url, null);
        break;
      case 'legacy_hash':
        if (a.legacy) await seedRow(sourceId, `seed-${n}`, a.legacy.title, a.legacy.url, await generateArticleHash(a.legacy.title, a.legacy.url));
        break;
      case 'xml_hash':
        if (a.xml_title) await seedRow(sourceId, `seed-${n}`, a.xml_title, a.url, await generateArticleHash(a.xml_title, a.url));
        break;
      default:
        break;
    }
  }
}

async function createSchema(): Promise<void> {
  for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
}

/** Empties the dedupe tables (the schema is created once per test). */
async function resetDatabase(): Promise<Source> {
  await DB.prepare('DELETE FROM dedup_hashes').run();
  await DB.prepare('DELETE FROM articles_raw').run();
  await DB.prepare("DELETE FROM sqlite_sequence WHERE name IN ('articles_raw', 'dedup_hashes')").run();
  await DB.prepare('UPDATE sources SET active = 0').run();
  return (await DB.prepare(
    `INSERT INTO sources (name, feed_url, base_url, source_type, active) VALUES ('Dedupe Wire', ?1, 'https://n.test', 'rss', 1)
     ON CONFLICT(name) DO UPDATE SET feed_url = excluded.feed_url, active = 1 RETURNING *`
  ).bind(FEED).first<Source>())!;
}

async function snapshot() {
  const articles = await DB.prepare(
    'SELECT id, external_id, source_id, title, summary, url, raw_content, published_at, status, image_url, image_credit FROM articles_raw ORDER BY id'
  ).all();
  const hashes = await DB.prepare('SELECT id, hash, article_raw_id, hash_type FROM dedup_hashes ORDER BY id').all();
  return { articles: articles.results, hashes: hashes.results };
}

function serve(xml: string): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(xml, { status: 200 })));
}

/** Runs one implementation from a freshly seeded database; returns its result, the tables and its D1 statement count. */
async function runOnce(impl: 'old' | 'new', xml: string, modes: SeedMode[]) {
  const source = await resetDatabase();
  const articles = parseRss(xml);
  seedRowCounter = 0;
  await seed(source.id, articles, modes);
  const before = await snapshot();
  serve(xml);
  const counter = createD1QueryCounter();
  const result = await runWithD1QueryCounter(counter, () =>
    impl === 'old'
      ? oldIngest(new DbClient(DB), source, articles)
      : fetchAndIngest(createMockEnv({ DB }), source),
  );
  const after = await snapshot();
  const beforeIds = new Set(before.articles.map((a: any) => a.external_id));
  const inserted = after.articles.filter((a: any) => !beforeIds.has(a.external_id)).map((a: any) => a.external_id);
  const skipped = articles.map((a) => a.external_id).filter((id) => !inserted.includes(id));
  return { result, after, inserted, skipped, queries: counter.queries };
}

describe('batched dedupe lookups are equivalent to the per-item lookups', () => {
  beforeEach(createSchema);
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('the fixture exercises legacy identity, XML-title and in-feed duplicate paths', () => {
    const parsed = parseRss(rss(richItems('x')));
    expect(parsed.length).toBe(8);
    expect(parsed.filter((a) => a.legacy).length).toBe(5);
    expect(parsed.filter((a) => a.xml_title).length).toBe(2);
    expect(parsed.filter((a) => a.legacy && a.xml_title).length).toBe(2);
    expect(parsed.filter((a) => a.legacy && a.legacy.external_id !== a.external_id).length).toBe(4);
    // Items 1 and 5 share title and link (one hash) but not the guid.
    expect(parsed[0].title).toBe(parsed[4].title);
    expect(parsed[0].external_id).not.toBe(parsed[4].external_id);
  });

  it('every single-item stored form gives the same inserted and skipped sets', async () => {
    const xml = rss(richItems('s'));
    const parsed = parseRss(xml);
    const n = parsed.length;
    for (let item = 0; item < n; item++) {
      // Legacy and XML-title forms exist only for items that have them (otherwise they equal 'none').
      const modes = MODES.filter((m) =>
        (m !== 'legacy_external_id' && m !== 'legacy_hash') || parsed[item].legacy).filter((m) => m !== 'xml_hash' || parsed[item].xml_title);
      for (const mode of modes) {
        const modes: SeedMode[] = Array(n).fill('none');
        modes[item] = mode;
        const oldRun = await runOnce('old', xml, modes);
        const newRun = await runOnce('new', xml, modes);
        const label = `item ${item}, mode ${mode}`;
        expect(newRun.result, label).toEqual(oldRun.result);
        expect(newRun.inserted, label).toEqual(oldRun.inserted);
        expect(newRun.skipped, label).toEqual(oldRun.skipped);
        expect(newRun.after, label).toEqual(oldRun.after);
      }
    }
  });

  it('random mixes of stored forms across a multi-group feed give identical tables', async () => {
    const xml = rss([...richItems('a'), ...richItems('b'), ...richItems('c')]);
    const n = parseRss(xml).length;
    for (let s = 1; s <= 25; s++) {
      const rand = prng(s);
      const modes = Array.from({ length: n }, () => MODES[Math.floor(rand() * MODES.length)]);
      const oldRun = await runOnce('old', xml, modes);
      const newRun = await runOnce('new', xml, modes);
      expect(newRun.result, `seed ${s}`).toEqual(oldRun.result);
      expect(newRun.inserted, `seed ${s}`).toEqual(oldRun.inserted);
      expect(newRun.after, `seed ${s}`).toEqual(oldRun.after);
    }
  });

  it('IN-lists longer than one chunk stay equivalent and use one statement per chunk', async () => {
    const items: string[] = [];
    for (let g = 0; g < 40; g++) items.push(...richItems(`k${g}`)); // 320 items, 280 distinct hashes
    const xml = rss(items);
    const parsed = parseRss(xml);
    const distinctHashes = new Set(await Promise.all(parsed.map((a) => generateArticleHash(a.title, a.url)))).size;
    expect(distinctHashes).toBeGreaterThan(2 * D1_IN_LIST_CHUNK_SIZE);
    // Everything already stored by hash: only the first-round lookup runs.
    const modes: SeedMode[] = Array(parsed.length).fill('hash');

    const oldRun = await runOnce('old', xml, modes);
    const newRun = await runOnce('new', xml, modes);

    expect(newRun.after).toEqual(oldRun.after);
    expect(newRun.result).toEqual(oldRun.result);
    expect(oldRun.queries).toBe(parsed.length); // one hash lookup per item
    expect(newRun.queries).toBe(Math.ceil(distinctHashes / D1_IN_LIST_CHUNK_SIZE));
  });

  it('a representative production-like run: lookups drop from one or more per item to at most three per source', async () => {
    // 10 items stored before entity decoding (found by external_id), 19 stored by hash, 1 new.
    const verge: string[] = [];
    for (let i = 0; i < 10; i++) {
      verge.push(`<item><title><![CDATA[Story ${i}&#8217;s headline]]></title><link>https://n.test/v/${i}</link><guid>v-${i}</guid></item>`);
    }
    for (let i = 0; i < 20; i++) {
      verge.push(`<item><title>Ars story ${i}</title><link>https://n.test/a/${i}</link><guid>a-${i}</guid></item>`);
    }
    const xml = rss(verge);
    const parsed = parseRss(xml);
    const modes: SeedMode[] = parsed.map((_, i) => (i < 10 ? 'external_id' : i < 29 ? 'hash' : 'none'));

    const oldRun = await runOnce('old', xml, modes);
    const newRun = await runOnce('new', xml, modes);

    expect(newRun.after).toEqual(oldRun.after);
    expect(newRun.inserted).toEqual(['a-19']);
    // Old: 19 hash hits (1 each), 10 external_id hits (hash + external_id), and the new plain
    // item (hash + external_id lookups, then article and hash writes).
    expect(oldRun.queries).toBe(19 + 10 * 2 + 2 + 2);
    // New: one hash IN-list, one external_id IN-list and one XML-title hash IN-list, plus the same 2 writes.
    expect(newRun.queries).toBe(3 + 2);
  });
});

describe('D1 query counter', () => {
  beforeEach(async () => {
    await createSchema();
    await resetDatabase();
    vi.spyOn(processorModule, 'processArticle').mockResolvedValue(undefined);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('counts statements, each statement of a batch, and nothing outside a scope', async () => {
    expect(countedD1(DB)).toBe(DB);
    const counter = createD1QueryCounter();
    await runWithD1QueryCounter(counter, async () => {
      const db = countedD1(DB);
      expect(db).not.toBe(DB);
      await db.prepare('SELECT 1').first();
      await db.prepare('SELECT ?1 AS v').bind(2).all();
      await db.batch([db.prepare('SELECT 1'), db.prepare('SELECT 2'), db.prepare('SELECT ?1').bind(3)]);
    });
    expect(counter).toEqual({ queries: 5, active: true });
  });

  it('a failing counter never breaks a query', async () => {
    const broken = { active: true, get queries() { return 0; }, set queries(_v: number) { throw new Error('counter broken'); } };
    const row = await runWithD1QueryCounter(broken as any, () => countedD1(DB).prepare('SELECT 7 AS v').first<{ v: number }>());
    expect(row).toEqual({ v: 7 });
  });

  it('records the run total in the job result and one log line, and issues no D1 query of its own', async () => {
    serve(rss(richItems('p')));
    // An outer wrapper sees every statement the run sends, including the final status update.
    let outer = 0;
    const realOf = new WeakMap<object, D1PreparedStatement>();
    const wrapStmt = (s: D1PreparedStatement): D1PreparedStatement => {
      const p = new Proxy(s, {
        get(t, k) {
          if (k === 'bind') return (...a: unknown[]) => wrapStmt(t.bind(...a));
          if (k === 'first' || k === 'all' || k === 'run' || k === 'raw') return (...a: unknown[]) => { outer++; return (t[k] as any)(...a); };
          const v = Reflect.get(t, k);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      realOf.set(p, s);
      return p;
    };
    const outerDb = new Proxy(DB, {
      get(t, k) {
        if (k === 'prepare') return (sql: string) => wrapStmt(t.prepare(sql));
        if (k === 'batch') return (stmts: D1PreparedStatement[]) => { outer += stmts.length; return t.batch(stmts.map((s) => realOf.get(s) ?? s)); };
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(String(args[0])); });

    await runPipeline(createMockEnv({ DB: outerDb }));

    const row = await DB.prepare("SELECT id, status, result FROM pipeline_jobs WHERE job_type = 'pipeline-run' ORDER BY id DESC LIMIT 1").first<any>();
    const summary = JSON.parse(row.result);
    expect(row.status).toBe('completed');
    expect(summary.d1_queries).toBeGreaterThan(0);
    // Everything the run sent, except the final update that stores the count.
    expect(outer).toBe(summary.d1_queries + 1);
    const line = logs.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((l) => l?.event === 'pipeline_d1_queries');
    expect(line).toEqual({ event: 'pipeline_d1_queries', job_id: row.id, d1_queries: summary.d1_queries });
  });
});
