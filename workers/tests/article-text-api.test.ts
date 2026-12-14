/// <reference types="vite/client" />
/**
 * Read-time HTML entity decoding on API responses against isolated local D1 & KV (Miniflare):
 * proves rows stored before PR #46 decode once when served by /api/v1/feed,
 * /api/v1/events/:hash (articles list), and /api/v1/articles/:id without
 * modifying stored D1 text, URLs/IDs/raw_content, or KV cache keys and TTLs.
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-e2e.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { route } from '../src/router';
import { buildSignedRequest } from '../src/utils/hmac';
import { generateCacheKey } from '../src/utils/cache';
import { createMockEnv, TEST_SECRET } from './setup';
import type { Env } from '../src/types';

const bindings = workerEnv as unknown as { DB: D1Database; CACHE: KVNamespace };
const DB = bindings.DB;
const EVENT_HASH = 'read-entity-decode-event';

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

let nonce = 0;
async function get(path: string, env: Env): Promise<any> {
  const ts = Math.floor(Date.now() / 1000);
  const req = await buildSignedRequest(
    new Request(`http://localhost${path}`, { method: 'GET' }),
    TEST_SECRET,
    `read-decode-${++nonce}`,
    ts,
  );
  const res = await route(req, env);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: any }).data;
}

const STORED_ARTICLES: Array<{
  id: number;
  source: string;
  storedTitle: string;
  storedSummary: string | null;
  expectedTitle: string;
  expectedSummary: string | null;
  url: string;
  rawContent: string;
  publishedAt: number;
}> = [
  {
    id: 1,
    source: 'The Verge',
    storedTitle: 'Verge&#8217;s &#8216;AI&#8217; deal &#038; Apple&#x2019;s plan &amp; more',
    storedSummary: 'Stored summary&#8217;s &amp; updates &#038; &#x201C;quotes&#x201D;.',
    expectedTitle: 'Verge’s ‘AI’ deal & Apple’s plan & more',
    expectedSummary: 'Stored summary’s & updates & “quotes”.',
    url: 'https://news.example.test/verge?a=1&amp;b=2',
    rawContent: '<item><title>Raw &amp; untouched &#8217;</title></item>',
    publishedAt: 1760005000,
  },
  {
    id: 2,
    source: 'The Verge',
    storedTitle: 'Plain headline without entities',
    storedSummary: 'Plain summary without any entities at all.',
    expectedTitle: 'Plain headline without entities',
    expectedSummary: 'Plain summary without any entities at all.',
    url: 'https://news.example.test/plain',
    rawContent: '<item><title>Plain headline without entities</title></item>',
    publishedAt: 1760004000,
  },
  {
    id: 3,
    source: 'TechCrunch',
    storedTitle: 'AT&T & Lone & Headline',
    storedSummary: 'AT&T & friends keep lone & intact',
    expectedTitle: 'AT&T & Lone & Headline',
    expectedSummary: 'AT&T & friends keep lone & intact',
    url: 'https://news.example.test/att',
    rawContent: '<item><title>AT&amp;T</title></item>',
    publishedAt: 1760003000,
  },
  {
    id: 4,
    source: 'The Verge',
    storedTitle: 'Headline with &amp; null summary&#8217;s case',
    storedSummary: null,
    expectedTitle: 'Headline with & null summary’s case',
    expectedSummary: null,
    url: 'https://news.example.test/null-summary',
    rawContent: '<item><title>Null summary</title></item>',
    publishedAt: 1760002000,
  },
  {
    id: 5,
    source: 'TechCrunch',
    storedTitle: 'Single-pass &amp;lt;script&amp;gt; guard',
    storedSummary: 'Single-pass &amp;amp; &amp;#8217; check',
    expectedTitle: 'Single-pass &lt;script&gt; guard',
    expectedSummary: 'Single-pass &amp; &#8217; check',
    url: 'https://news.example.test/single-pass',
    rawContent: '<item><title>Single pass</title></item>',
    publishedAt: 1760001000,
  },
  {
    id: 6,
    source: 'TechCrunch',
    storedTitle: 'Plain title stays unchanged',
    storedSummary: '&lt;img src=&quot;https://unapproved.example.test/photo.jpg&quot;&gt;<p>Nested <b>summary</b> &amp; &#8217;26</p><script>alert(1)</script><style>.x{}</style>',
    expectedTitle: 'Plain title stays unchanged',
    expectedSummary: 'Nested summary & ’26',
    url: 'https://news.example.test/html-strip',
    rawContent: '<item><description>&lt;img src="https://unapproved.example.test/photo.jpg"&gt;</description></item>',
    publishedAt: 1760000900,
  },
  {
    id: 7,
    source: 'The Verge',
    storedTitle: 'Why a < b stays intact',
    storedSummary: '<img src="https://platform.theverge.com/uploads/only.jpg">',
    expectedTitle: 'Why a < b stays intact',
    expectedSummary: '',
    url: 'https://news.example.test/empty-after-strip',
    rawContent: '<item><title>Why a &lt; b stays intact</title></item>',
    publishedAt: 1760000800,
  },
];

describe('API read-time HTML entity decoding (local D1 & KV)', () => {
  let env: Env;

  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare(
      "INSERT INTO events (id, event_hash, title, description, severity, started_at) VALUES (1, ?1, 'Read Decode Event', 'Event desc', 'high', 1760000000)",
    )
      .bind(EVENT_HASH)
      .run();
    for (const a of STORED_ARTICLES) {
      await DB.prepare(
        `INSERT INTO articles_raw (id, external_id, source_id, title, summary, url, raw_content, published_at, status)
         VALUES (?1, ?2, (SELECT id FROM sources WHERE name = ?3), ?4, ?5, ?6, ?7, ?8, 'processed')`,
      )
        .bind(a.id, `ext-${a.id}`, a.source, a.storedTitle, a.storedSummary, a.url, a.rawContent, a.publishedAt)
        .run();
      await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, 1)').bind(a.id).run();
    }
    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  function assertArticleTextAndInvariants(item: any, expected: (typeof STORED_ARTICLES)[number]): void {
    expect(item.title).toBe(expected.expectedTitle);
    expect(item.summary).toBe(expected.expectedSummary);
    expect(item.url).toBe(expected.url);
    expect(item.external_id).toBe(`ext-${expected.id}`);
    expect(item.source).toBe(expected.source);
    expect(item.image_url ?? null).toBeNull();
  }

  it('decodes stored legacy entities once across feed, event detail, and article detail without double-decoding on cache hits', async () => {
    // Pass 1 (cache miss) and Pass 2 (KV cache hit) must match identically.
    for (let pass = 0; pass < 2; pass++) {
      const feed = await get('/api/v1/feed', env);
      expect(feed.items.map((i: any) => i.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      for (const expected of STORED_ARTICLES) {
        const item = feed.items.find((i: any) => i.id === expected.id);
        assertArticleTextAndInvariants(item, expected);
      }

      const eventDetail = await get(`/api/v1/events/${EVENT_HASH}`, env);
      for (const expected of STORED_ARTICLES) {
        const item = eventDetail.articles.find((i: any) => i.id === expected.id);
        assertArticleTextAndInvariants(item, expected);
      }

      for (const expected of STORED_ARTICLES) {
        const article = await get(`/api/v1/articles/${expected.id}`, env);
        assertArticleTextAndInvariants(article, expected);
      }
    }

    // Stored D1 rows remain completely untouched (no backfill or mutation).
    const storedRows = await DB.prepare(
      'SELECT id, title, summary, url, raw_content FROM articles_raw ORDER BY id',
    ).all<{ id: number; title: string; summary: string | null; url: string; raw_content: string }>();
    expect(storedRows.results).toEqual(
      STORED_ARTICLES.map((a) => ({
        id: a.id,
        title: a.storedTitle,
        summary: a.storedSummary,
        url: a.url,
        raw_content: a.rawContent,
      })),
    );
  });

  // Keys are unchanged. TTLs were raised from 60 s and 300 s: the free plan allows 1,000 KV writes a day (see FEED_CACHE_TTL_SECONDS in router.ts).
  it('preserves existing KV cache keys and caches the feed for 600s, event_detail and article_detail for 900s', async () => {
    const now = Math.floor(Date.now() / 1000);
    await get('/api/v1/feed', env);
    await get(`/api/v1/events/${EVENT_HASH}`, env);
    await get('/api/v1/articles/1', env);

    const ttl = async (key: string) => {
      const { keys } = await bindings.CACHE.list({ prefix: key });
      const entry = keys.find((k) => k.name === key);
      return (entry?.expiration ?? 0) - now;
    };

    const feedKey = generateCacheKey('feed', { limit: 20, offset: 0 });
    expect(await ttl(feedKey)).toBeGreaterThanOrEqual(598);
    expect(await ttl(feedKey)).toBeLessThanOrEqual(601);

    for (const key of [
      generateCacheKey('event_detail', { hash: EVENT_HASH }),
      generateCacheKey('article_detail', { id: 1 }),
    ]) {
      expect(await ttl(key)).toBeGreaterThanOrEqual(898);
      expect(await ttl(key)).toBeLessThanOrEqual(901);
    }
  });
});
