/// <reference types="vite/client" />
/**
 * Single-source severity cap (utils/severity.ts), article categories
 * (utils/categories.ts) and the relevance filter (utils/relevance.ts), as
 * pure rules and through the API and the pipeline against an isolated local
 * D1 and KV (Miniflare). Gemini is stubbed; no request leaves the test.
 *
 * Relevance fixtures are real titles from The Verge and Ars Technica
 * (production, 2026-11-21 to 2026-12-12).
 *
 * See pipeline-e2e.test.ts for why `cloudflare:test-internal` is imported.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-e2e.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import clientSource from '../src/db/client.ts?raw';
import { route } from '../src/router';
import { runPipeline } from '../src/tasks/orchestrator';
import { buildSignedRequest } from '../src/utils/hmac';
import { capSeverity, cappedSeveritySql } from '../src/utils/severity';
import { CATEGORIES, CATEGORY_TOPICS, TITLE_KEYWORDS, categoryForTopics, eventCategory, topicCategory, topicKey } from '../src/utils/categories';
import { relevanceDropReason } from '../src/utils/relevance';
import { precomputeEventsCache } from '../src/utils/events-cache';
import { createMockEnv, TEST_SECRET } from './setup';
import type { Env } from '../src/types';

const bindings = workerEnv as unknown as { DB: D1Database; CACHE: KVNamespace };
const DB = bindings.DB;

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
  const req = await buildSignedRequest(new Request(`http://localhost${path}`, { method: 'GET' }), TEST_SECRET, `dq-${++nonce}`, ts);
  const res = await route(req, env);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: any }).data;
}

describe('relevance filter (titles only, conservative)', () => {
  const DROPPED: [string, string][] = [
    ['The best Black Friday deals on AirPods, MacBooks, and other Apple gear', 'deals'],
    ['Nintendo’s Switch 2 console is $50 off for Black Friday', 'deals'],
    ['Peacock subscriptions are up to 66 percent off for Black Friday', 'deals'],
    ['Anker’s 100W universal travel charger is down to $60, its lowest price yet', 'deals'],
    ['The Garmin Forerunner 265S is down to $300, its best price of the year', 'deals'],
    ['Metroid Prime 4: Beyond is over half off for Switch 2', 'deals'],
    ['Harman Kardon’s classic, see-through SoundSticks 4 are half off', 'deals'],
    ['Kodak’s ultra-cute Charmera keychain camera is on sale for just $30', 'deals'],
    ['Cyber Monday is your last chance to save big on Hulu, Disney Plus, and HBO Max', 'deals'],
    ['The Verge’s guide to affordable holiday gifts under $25', 'buying_guide'],
    ['Books, bikes, and The Burbs: These are Ars staff’s holiday gift picks for 2026', 'buying_guide'],
    ['Beyond the Spider-Verse’s first trailer asks what makes Miles a hero', 'entertainment'],
    ['Dunk and Egg are back and a bit bored in Knight of the Seven Kingdoms S2 teaser', 'entertainment'],
    ['The Game Awards 2026: All the biggest news and trailers', 'gaming'],
  ];
  const KEPT = [
    // Shopping-season words without a price signal
    'Meta Muse can now do your Black Friday shopping at Walmart',
    'My AI shopping agent failed me on Black Friday',
    'Muse Charm launches this week, and it’s going on sale today',
    // "deal" as business news, percentages that are not discounts
    'Kai Cenat signs Amazon deal that spans Twitch and Prime Video',
    'Apple’s improving Siri AI responses through licensing deals with several news publishers',
    'Flock is laying off 28 percent of its workers after ‘challenging’ year',
    'Spotify is cutting 5 percent of its global workforce',
    // Entertainment or gaming with a technology or business subject
    'Apple renews Ted Lasso for season 5',
    'Valve cancels indie game showcase amid a deluge of AI slop',
    'Google tapped the studio behind Monument Valley for its new AI game-making tool',
    'Review: The Asus ProArt P16 offers a glimpse of a future powered by local AI',
    'Voyager 1 stopped communicating, so NASA tried turning it off and on again',
    '',
    // Review of PR #62: business deals, market prices, season-related industry
    // news, rankings and product teasers are news, not shopping.
    'OpenAI strikes deals for licensed training data',
    'Google signs billion-dollar deals for nuclear power',
    'Microsoft and Nvidia reach deals on AI chips',
    'US and EU strike deals on AI regulation',
    'Apple faces antitrust scrutiny over search deals under ruling',
    'The 10 biggest AI deals of 2026',
    'Top AI cloud deals reshape the startup market',
    'Nvidia stock drops to $95 amid export ban',
    'Bitcoin drops to $80,000',
    'OpenAI API price drop intensifies AI price war',
    'Anthropic API is now just $3 per million tokens',
    'Shopify hits $9B in Black Friday sales',
    'Amazon Prime Day sales hit record $14B with AI shopping tools',
    'FTC investigates Black Friday dynamic price hikes',
    'Cloudflare says Black Friday traffic strained low cache hit rate',
    'The 5 best AI coding models released in 2026',
    '10 best AI research breakthroughs of the year',
    'A first look at SpaceX Starship Flight 8 launchpad',
    'Waymo shares first look at sixth-gen robotaxi',
    'Samsung shares teaser for tri-fold smartphone',
    // "Review:" alone is not a gaming cue.
    'Review: Godzilla Minus Zero joins the list of truly stellar sequels',
  ];

  it.each(DROPPED)('drops "%s" (%s)', (title, reason) => {
    expect(relevanceDropReason(title)).toBe(reason);
  });

  it.each(KEPT.map((t) => [t]))('keeps "%s"', (title) => {
    expect(relevanceDropReason(title)).toBeNull();
  });
});

describe('single-source severity cap', () => {
  const SEVERITIES = ['critical', 'high', 'warning', 'medium', 'info', 'low', 'unknown', 'HIGH'];

  it('serves at most medium below two sources and the stored value from two', () => {
    expect(SEVERITIES.map((s) => capSeverity(s, 1))).toEqual(['medium', 'medium', 'medium', 'medium', 'info', 'low', 'unknown', 'medium']);
    expect(SEVERITIES.map((s) => capSeverity(s, 0))).toEqual(SEVERITIES.map((s) => capSeverity(s, 1)));
    expect(SEVERITIES.map((s) => capSeverity(s, 2))).toEqual(SEVERITIES);
    expect(capSeverity(null, 1)).toBeNull();
  });

  it('the SQL form gives the same answer as capSeverity, and the queries use it verbatim', async () => {
    for (const severity of SEVERITIES) {
      for (const sources of [0, 1, 2, 3]) {
        const row = await DB.prepare(`SELECT ${cappedSeveritySql('?1', '?2')} AS s`).bind(severity, sources).first<{ s: string }>();
        expect(row?.s).toBe(capSeverity(severity, sources));
      }
    }
    expect(clientSource).toContain(cappedSeveritySql('e.severity', 'COUNT(DISTINCT a.source_id)'));
    expect(clientSource).toContain(cappedSeveritySql(
      'e.severity',
      '(SELECT COUNT(DISTINCT a2.source_id) FROM article_events ae2 JOIN articles_raw a2 ON a2.id = ae2.article_raw_id WHERE ae2.event_id = e.id)'
    ));
  });
});

describe('categories', () => {
  it('matches topic names and slugs alike', () => {
    expect(topicKey('Government & Policy')).toBe('government policy');
    expect(topicKey('government---policy')).toBe('government policy');
    expect(topicCategory('Artificial Intelligence')).toBe('ai');
    expect(topicCategory('artificial-intelligence')).toBe('ai');
    expect(topicCategory('Cybersecurity')).toBe('security');
    expect(topicCategory('Media & Entertainment')).toBe('entertainment');
    expect(topicCategory('Jensen Huang')).toBeNull();
  });

  it('takes the earliest category in CATEGORY_ORDER and falls back to tech', () => {
    expect(categoryForTopics(['Gaming', 'AI'])).toBe('ai');
    expect(categoryForTopics(['NVIDIA', 'Policy', 'Gadgets'])).toBe('policy');
    expect(categoryForTopics(['Black Friday'])).toBe('tech');
    expect(categoryForTopics([])).toBe('tech');
  });

  it('gives an event a mapped category from topics, else from title words, else null', () => {
    expect(eventCategory('Anything', ['Gaming', 'AI'])).toBe('ai');
    expect(eventCategory('Retailer breach', ['Jensen Huang'])).toBeNull();
    expect(eventCategory('OpenAI ships a new model')).toBe('ai');
    expect(eventCategory('Self-driving cars stall in Phoenix')).toBe('transportation');
    expect(eventCategory('Quarterly results beat estimates')).toBeNull();
    expect(eventCategory('')).toBeNull();
  });

  it('maps every topic and title keyword to one category and every key is already normalized', () => {
    for (const table of [CATEGORY_TOPICS, TITLE_KEYWORDS]) {
      const seen = new Map<string, string>();
      for (const [category, keys] of Object.entries(table)) {
        expect(CATEGORIES).toContain(category);
        for (const key of keys) {
          expect(topicKey(key)).toBe(key);
          expect(seen.get(key) ?? category).toBe(category);
          seen.set(key, category);
        }
      }
    }
  });

  it('classifies real production event titles and avoids false science/null traps', () => {
    // Previously wrong "science" or null production titles from the 50-event sample:
    const cases: Array<[string, string | null, string[]?]> = [
      ['SpaceX-Tesla Merger Called Off', 'business'],
      ['Oura Acquires Counsel Health', 'business'],
      ['Ukraine Drone Attack Verified by Commercial Satellites', null],
      ['IBM Quantum Day 2026 Financial Forecast', 'business'],
      ['Rollout of GPT-6.3 Astra', 'ai'],
      ['Launch of GPT-6.3 Astra', 'ai'],
      ['Lutnick Lobbies Senators Regarding Nvidia Chip Row Blame', 'policy'],
      ['Healthcare CEO Compensation Report Released', 'business'],
      ['LiveWire Files for Chapter 11 Bankruptcy', 'business'],
      ['CDC updates 2026 measles death toll', 'science'],
      ['FISA Section 702 NDAA Extension Fails', 'policy'],
      ['Nasdaq 100 Annual Reshuffle', 'business'],
      // Real production titles that must stay unchanged:
      ['OpenAI Misses November Targets', 'ai'],
      ['Ledger Bitcoin App Security Flaw', 'security'],
      ['Court Denies Stay on FCC TV Ownership Cap Repeal', 'policy'],
      ['European startups test blockchain for identity and records', 'business'],
      ['Netflix Secures FIFA World Cup Streaming Rights', 'entertainment'],
      ['Communication Restored', null],
      ['Model 7 Crosses Warning Threshold', null],
      ['Release and Review of the KO-Amp 35', null],
      // Topic-backed detail overrides title fallback when matching topics exist:
      ['Healthcare CEO Compensation Report Released', 'business', ['Health', 'Healthcare', 'CEO compensation']],
      ['Lutnick Lobbies Senators Regarding Nvidia Chip Row Blame', 'policy', ['NVIDIA', 'Semiconductors', 'Government and policy']],
      ['SpaceX-Tesla Merger Called Off', 'business', ['SpaceX', 'Elon Musk', 'Tesla', 'Business', 'Merger']],
      // chip, GPU, quantum, space only when the title clearly says so:
      ['Startup raises $50M Series B funding', 'business'],
      ['Databricks files for IPO', 'business'],
      ['Chipmaker reports Q3 earnings', 'business'],
      ['Nvidia unveils next-gen GPU', 'devices'],
      ['TSMC 2nm chip enters mass production', 'devices'],
      ['Blue chip stocks rally on earnings', 'business'],
      ['Friends chip in for birthday gift', null],
      ['IBM unveils 1,000-qubit quantum processor', 'science'],
      ['Quantum leap in office design', null],
      ['NASA launches deep space telescope mission', 'science'],
      ['Tight disk space limits software updates', 'software'],
      ['New office space opens downtown', null],
      // Ambiguous title words dropped or tightened to require context:
      ['Company to monitor employee emails', null],
      ['Kafka streaming platform adds exactly-once', null],
      ['Steam locomotive returns', null],
      ['Doctors film surgery', null],
      ['Company books audited', null],
      ['Potato chips recall expands', null],
      ['Valve announces Steam Deck OLED', 'gaming'],
      ['Movie tops holiday box office', 'entertainment'],
      ['Disney raises streaming service prices', 'entertainment'],
    ];
    for (const [title, expected, topics] of cases) {
      expect(eventCategory(title, topics)).toBe(expected);
    }
  });
});

describe('API and pipeline (local D1)', () => {
  let env: Env;
  const NOW = Math.floor(Date.now() / 1000);

  async function source(name: string): Promise<number> {
    const row = await DB.prepare("INSERT INTO sources (name, base_url, active) VALUES (?1, 'https://x.test', 1) RETURNING id").bind(name).first<{ id: number }>();
    return row!.id;
  }

  let articleSeq = 0;
  async function event(hash: string, severity: string, sourceIds: number[], publishedAt: number, topic?: string): Promise<void> {
    const ev = await DB.prepare("INSERT INTO events (event_hash, title, severity, started_at) VALUES (?1, ?1, ?2, ?3) RETURNING id")
      .bind(hash, severity, publishedAt).first<{ id: number }>();
    for (const sourceId of sourceIds) {
      articleSeq++;
      const a = await DB.prepare(`INSERT INTO articles_raw (external_id, source_id, title, url, published_at, status)
        VALUES (?1, ?2, ?3, ?4, ?5, 'processed') RETURNING id`)
        .bind(`dq-${articleSeq}`, sourceId, `${hash} story ${articleSeq}`, `https://x.test/${articleSeq}`, publishedAt).first<{ id: number }>();
      await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(a!.id, ev!.id).run();
      if (topic) {
        await DB.prepare('INSERT OR IGNORE INTO topics (name, slug) VALUES (?1, ?2)').bind(topic, topic.toLowerCase().replace(/[^a-z0-9]/g, '-')).run();
        await DB.prepare('INSERT INTO article_topics (article_raw_id, topic_id, confidence) VALUES (?1, (SELECT id FROM topics WHERE name = ?2), 1.0)').bind(a!.id, topic).run();
      }
    }
  }

  beforeEach(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    // The seeded starter sources would be fetched by the pipeline.
    await DB.prepare('UPDATE sources SET active = 0').run();
    env = createMockEnv({ DB, CACHE: bindings.CACHE });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('/api/v1/events serves capped severities, ranks corroborated events first in a tier and filters on the capped value', async () => {
    const a = await source('Source A');
    const b = await source('Source B');
    // Same freshness tier ('active': single article or older than a day, under two days).
    await event('single-critical', 'critical', [a], NOW - 30 * 3600);
    await event('multi-medium', 'medium', [a, b], NOW - 40 * 3600);
    await event('multi-high', 'high', [a, b], NOW - 44 * 3600);
    await event('single-low', 'low', [b], NOW - 30 * 3600);

    // Public events are served from KV; the hourly run fills it.
    expect((await precomputeEventsCache(env, Math.floor(Date.now() / 1000), 0)).failed).toBe(0);

    const list = await get('/api/v1/events', env);
    expect(list.items.map((e: any) => [e.hash, e.severity])).toEqual([
      ['multi-high', 'high'],
      ['multi-medium', 'medium'],
      ['single-critical', 'medium'],
      ['single-low', 'low'],
    ]);

    const high = await get('/api/v1/events?severity=high', env);
    expect(high.items.map((e: any) => e.hash)).toEqual(['multi-high']);
    const critical = await get('/api/v1/events?severity=critical', env);
    expect(critical.items).toEqual([]);

    const detail = await get('/api/v1/events/single-critical', env);
    expect(detail.event.severity).toBe('medium');
    const corroborated = await get('/api/v1/events/multi-high', env);
    expect(corroborated.event.severity).toBe('high');

    // Stored values are untouched.
    const stored = await DB.prepare("SELECT severity FROM events WHERE event_hash = 'single-critical'").first<{ severity: string }>();
    expect(stored?.severity).toBe('critical');
  });

  it('/api/v1/feed fills category from stored topics, old names included', async () => {
    const a = await source('Source A');
    await event('ai-story', 'medium', [a], NOW - 3600, 'Artificial Intelligence');
    await event('policy-story', 'medium', [a], NOW - 7200, 'Government & Policy');
    await event('plain-story', 'medium', [a], NOW - 9000);

    const feed = await get('/api/v1/feed', env);
    expect(feed.items.map((i: any) => [i.title.split(' ')[0], i.category])).toEqual([
      ['ai-story', 'ai'],
      ['policy-story', 'policy'],
      ['plain-story', 'tech'],
    ]);
  });

  it('the pipeline marks off-topic items filtered, never sends them to Gemini and records the count', async () => {
    const FEED_URL = 'https://feeds.dq.test/rss.xml';
    await DB.prepare("INSERT INTO sources (name, feed_url, base_url, source_type, active) VALUES ('DQ Wire', ?1, 'https://dq.test', 'rss', 1)").bind(FEED_URL).run();
    const item = (n: number, title: string) => `<item><title>${title}</title><link>https://dq.test/${n}</link><guid>dq-${n}</guid>
      <description>Story ${n}</description><pubDate>${new Date((NOW - n * 60) * 1000).toUTCString()}</pubDate></item>`;
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>DQ</title>
      ${item(1, 'Acme recalls home robots after battery fires')}
      ${item(2, 'The best Black Friday deals on robot vacuums')}
      ${item(3, 'Beyond the Spider-Verse&#8217;s first trailer asks what makes Miles a hero')}
      </channel></rss>`;
    const prompts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === FEED_URL) return new Response(rss, { status: 200, headers: { 'Content-Type': 'application/rss+xml' } });
      if (new URL(url).host === 'generativelanguage.googleapis.com') {
        const prompt: string = JSON.parse(String(init?.body ?? '{}')).contents?.[0]?.parts?.[0]?.text ?? '';
        prompts.push(prompt);
        if (prompt.startsWith('Analyze this article')) {
          return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: 'Recall.', topics: ['Robotics'], events: [] }) }] } }] });
        }
        return new Response('stubbed', { status: 400 });
      }
      throw new Error(`Unexpected outbound fetch: ${url}`);
    }));

    await runPipeline(env);

    const statuses = (await DB.prepare("SELECT title, status FROM articles_raw WHERE external_id LIKE 'dq-%' ORDER BY external_id").all<{ title: string; status: string }>()).results;
    expect(statuses.map((r) => r.status)).toEqual(['processed', 'filtered', 'filtered']);
    expect(prompts.filter((p) => p.startsWith('Analyze this article'))).toHaveLength(1);
    expect(prompts.some((p) => p.includes('Black Friday') || p.includes('Spider-Verse'))).toBe(false);

    const job = await DB.prepare("SELECT result FROM pipeline_jobs WHERE job_type = 'pipeline-run' ORDER BY id DESC LIMIT 1").first<{ result: string }>();
    const summary = JSON.parse(job!.result);
    expect(summary.relevance_filtered).toEqual({ total: 2, deals: 1, buying_guide: 0, entertainment: 1, gaming: 0 });
    expect(summary.processing).toMatchObject({ attempted: 1, succeeded: 1 });

    // A second run neither re-ingests nor re-counts them.
    await runPipeline(env);
    const second = await DB.prepare("SELECT result FROM pipeline_jobs WHERE job_type = 'pipeline-run' ORDER BY id DESC LIMIT 1").first<{ result: string }>();
    expect(JSON.parse(second!.result).relevance_filtered.total).toBe(0);
    const feed = await get('/api/v1/feed', env);
    expect(feed.items.map((i: any) => i.title)).toEqual(['Acme recalls home robots after battery fires']);
  });
});
