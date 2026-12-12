/// <reference types="vite/client" />
/**
 * Event-match candidates (src/tasks/event-candidates.ts and
 * DbClient.getEventMatchCandidates) and how article processing uses them.
 *
 * Fixtures are real headlines and event titles from production (2026-11-21 to
 * 2026-12-12): stories that both The Verge and Ars Technica covered but that
 * were stored as two separate events. Gemini is never called: the enrichment
 * and match steps are mocked.
 *
 * See source-initialization.test.ts for why `cloudflare:test-internal` is used.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see header comment)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import clientSql from '../src/db/client.ts?raw';
import {
  contentTerms,
  MATCH_WINDOW_SECONDS,
  MAX_MATCH_CANDIDATES,
  overlapScore,
  selectMatchCandidates,
  type MatchCandidateEvent,
} from '../src/tasks/event-candidates';
import { createDbClient } from '../src/db/client';
import { processArticle } from '../src/tasks/processor';
import * as geminiModule from '../src/tasks/gemini';
import { resetModelRouterMemory } from '../src/tasks/model-router';
import { createMockEnv, createMockKVNamespace } from './setup';
import type { ArticleRaw } from '../src/types';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

async function run(sql: string): Promise<void> {
  for (const stmt of splitSql(sql)) await DB.prepare(stmt).run();
}

let nextId = 1;
function candidate(title: string, headlines: string[] = [], description: string | null = null): MatchCandidateEvent {
  const id = nextId++;
  return { id, event_hash: `h${id}`, title, description, severity: 'medium', headlines };
}

/** Earlier event (as stored) -> the later article and the event its enrichment produced. */
const SPLIT_STORIES: { earlier: [string, string]; later: { event: string; headline: string } }[] = [
  { earlier: ['Huawei Guilty Verdict on Trade Secrets Theft', 'Huawei found guilty of stealing trade secrets'],
    later: { event: 'Huawei Convicted of Trade Secret Theft and Sanctions Evasion', headline: 'Guilty: Huawei faces steep penalties for stealing T-Mobile, Cisco trade secrets' } },
  { earlier: ['Kagi Launches Public Beta of Kagi Mail', 'Google alternative Kagi launches an email service'],
    later: { event: 'Kagi Launches Kagi Mail Public Beta', headline: 'Google search alternative Kagi launches Gmail rival' } },
  { earlier: ['Polymarket Sues Utah Over Prediction Market Ban', 'Polymarket says gambling on anything is a First Amendment right'],
    later: { event: 'Polymarket sues Utah over gambling ban', headline: 'Polymarket sues Utah, says gambling ban violates First Amendment speech rights' } },
  { earlier: ['Valve cancels indie showcase', 'Valve’s canceled indie showcase has left some developers scrambling'],
    later: { event: 'Steam Next Fest Canceled', headline: "Steam's canceled Next Fest leaves indie developers scrambling to survive" } },
  { earlier: ['Merger Discussions Terminated', "SpaceX and Tesla abandon merger, can't agree on how much Tesla is worth"],
    later: { event: 'Tesla and SpaceX End Merger Talks', headline: 'Tesla and SpaceX give up on their mega merger' } },
  { earlier: ['Star Wars: Starfighter Trailer Release', 'Star Wars: Starfighter’s first trailer kicks off ‘an entirely new era’'],
    later: { event: 'Star Wars: Starfighter Teaser Release', headline: 'The Star Wars: Starfighter teaser is finally here' } },
  { earlier: ['Amazon field tests four-legged delivery robots', 'Amazon’s testing delivery robots that will carry packages to your door'],
    later: { event: 'Amazon rolls out delivery robots testing in Texas', headline: 'Amazon rolls out delivery robots again for deliveries to Texas customers' } },
  { earlier: ['Border System Vulnerabilities Expose Millions of Traveler Records', 'Researcher accessed Sam Altman, Bill Gates, and world leaders’ passports'],
    later: { event: 'Border Control System Vulnerability Exploit', headline: 'The passport data of world leaders was exposed by flaws in border systems' } },
  { earlier: ['OpenAI files lawsuit against Apple', 'OpenAI countersues Apple for allegedly stealing trade secrets'],
    later: { event: 'OpenAI Files Countersuit Against Apple', headline: 'OpenAI says Apple is trying to crush its hardware ambitions' } },
  { earlier: ['Ladybird Browser Alpha Launch', 'Ladybird, the first new browser engine in years, is now available to test'],
    later: { event: 'Ladybird Browser Alpha Release', headline: "Ladybird browser's first downloadable alpha is surprisingly capable" } },
];

/** Unrelated events active in the same days (decoys). */
const OTHER_EVENTS: [string, string][] = [
  ['Google Updates SynthID Detector with C2PA Support', 'Google’s SynthID Detector is checking for C2PA metadata now'],
  ['NASA Roman Space Telescope First Images', 'Here are the first photos from NASA’s new Roman Space Telescope'],
  ['Tidal Bans AI-Generated Music', 'Tidal will start banning AI-generated music next month'],
  ['Kodak Revives Microfilm Production', 'Kodak brings back microfilm as a backup against digital data loss'],
  ['Best Buy Brings Back Blu-ray Discs', 'Best Buy confirms Blu-ray discs are returning to most of its stores'],
  ['FCC Approves SpaceX Satellite Plan', 'FCC signs off on SpaceX’s plan to put up to 1 million data center satellites into space'],
  ['Apple Launches (RED) Product Lineup', 'Apple launches its first (RED) products in three years'],
  ['Jensen Huang Senate Hearing', '“Unbelievable”: Jensen Huang’s biggest stumbles at the Senate hearing'],
  ['Microsoft Windows Search Overhaul', 'Microsoft finally addresses years of complaints about Windows Search'],
  ['Amazon Bans Unsafe AI Toys', 'Amazon bans AI toys that taught kids about bondage and finding knives'],
];

describe('content terms and overlap', () => {
  it('normalizes case, apostrophes, plurals and stop words', () => {
    expect([...contentTerms('Huawei found guilty of stealing trade secrets')]).toEqual(['huawei', 'found', 'guilty', 'stealing', 'trade', 'secret']);
    expect([...contentTerms('Steam’s canceled Next Fest: 2027 batteries')]).toEqual(['steam', 'canceled', 'fest', '2027', 'battery']);
    expect(contentTerms(null).size).toBe(0);
  });

  it('needs two shared words; the score is shared words over the smaller set', () => {
    expect(overlapScore(new Set(['kagi', 'mail']), new Set(['kagi', 'mail', 'beta', 'launch']))).toEqual({ score: 1, shared: 2 });
    expect(overlapScore(new Set(['kagi', 'browser']), new Set(['kagi', 'mail']))).toEqual({ score: 0, shared: 1 });
  });
});

describe('selectMatchCandidates on production stories that were split', () => {
  it.each(SPLIT_STORIES.map((s) => [s.later.event, s]))('%s: the earlier event ranks first', (_name, story) => {
    const decoys = OTHER_EVENTS.map(([title, headline]) => candidate(title, [headline]));
    const target = candidate(story.earlier[0], [story.earlier[1]]);
    // The target sits among the decoys, not first.
    const pool = [...decoys.slice(0, 5), target, ...decoys.slice(5)];

    const selected = selectMatchCandidates({ title: story.later.event, description: null, articleTitle: story.later.headline }, pool);
    expect(selected[0]?.event.id).toBe(target.id);
    expect(selected.length).toBeLessThanOrEqual(MAX_MATCH_CANDIDATES);
  });

  it('offers nothing for an event that shares no story with the window', () => {
    const pool = OTHER_EVENTS.map(([title, headline]) => candidate(title, [headline]));
    const selected = selectMatchCandidates(
      { title: 'Ford Unveils Electric Pickup Pricing', description: 'Ford priced its new pickup', articleTitle: 'Ford’s cheaper electric pickup gets a price' },
      pool
    );
    expect(selected).toEqual([]);
  });

  it('keeps at most MAX_MATCH_CANDIDATES, best first', () => {
    const pool = Array.from({ length: 20 }, (_, i) => candidate(`Acme robot recall update ${i}`, [i < 3 ? 'Acme recalls home robots over battery fires' : 'Acme robot news']));
    const selected = selectMatchCandidates({ title: 'Acme Recalls Home Robots', description: 'Battery fires prompt a recall', articleTitle: 'Acme recalls home robots over battery fires' }, pool);
    expect(selected).toHaveLength(MAX_MATCH_CANDIDATES);
    expect(selected.slice(0, 3).map((s) => s.event.id)).toEqual(pool.slice(0, 3).map((c) => c.id));
  });
});

describe('event matching against local D1', () => {
  const NOW = Math.floor(Date.UTC(2026, 11, 12, 12) / 1000);
  let articleSeq = 0;

  async function addSource(): Promise<number> {
    const row = await DB.prepare(
      "INSERT INTO sources (name, feed_url, base_url, active) VALUES ('Test Source', NULL, 'https://t.test', 1) RETURNING id"
    ).first<{ id: number }>();
    return row!.id;
  }

  async function addEventWithArticle(sourceId: number, title: string, headline: string, publishedAt: number, status = 'active'): Promise<number> {
    articleSeq++;
    const article = await DB.prepare(
      `INSERT INTO articles_raw (external_id, source_id, title, url, published_at, fetched_at, status)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, 'processed') RETURNING id`
    ).bind(`x-${articleSeq}`, sourceId, headline, `https://t.test/${articleSeq}`, publishedAt).first<{ id: number }>();
    const event = await DB.prepare(
      `INSERT INTO events (event_hash, title, description, severity, status) VALUES (?1, ?2, NULL, 'medium', ?3) RETURNING id`
    ).bind(`ev-${articleSeq}`, title, status).first<{ id: number }>();
    await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(article!.id, event!.id).run();
    return event!.id;
  }

  function newArticle(sourceId: number, title: string, publishedAt: number | null): Promise<ArticleRaw> {
    articleSeq++;
    return DB.prepare(
      `INSERT INTO articles_raw (external_id, source_id, title, summary, url, raw_content, published_at, fetched_at, status)
       VALUES (?1, ?2, ?3, 'summary', ?4, 'content', ?5, ?6, 'processing') RETURNING *`
    ).bind(`n-${articleSeq}`, sourceId, title, `https://t.test/n${articleSeq}`, publishedAt, NOW).first<ArticleRaw>() as Promise<ArticleRaw>;
  }

  beforeEach(async () => {
    resetModelRouterMemory();
    await run(schemaSql);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('Unexpected outbound fetch in test');
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('getEventMatchCandidates returns active events with an article in the window, starting from the published_at index', async () => {
    const src = await addSource();
    const recent = await addEventWithArticle(src, 'Kagi Launches Public Beta of Kagi Mail', 'Google alternative Kagi launches an email service', NOW - 45 * 3600);
    await addEventWithArticle(src, 'Old story', 'Old headline', NOW - MATCH_WINDOW_SECONDS - 60);
    await addEventWithArticle(src, 'Closed story', 'Closed headline', NOW - 3600, 'closed');

    const rows = await createDbClient(createMockEnv({ DB })).getEventMatchCandidates(NOW - MATCH_WINDOW_SECONDS, 300);
    expect(rows).toEqual([
      { id: recent, event_hash: expect.any(String), title: 'Kagi Launches Public Beta of Kagi Mail', description: null, severity: 'medium',
        headlines: ['Google alternative Kagi launches an email service'] },
    ]);

    const sqlStart = clientSql.indexOf('async getEventMatchCandidates(');
    const start = clientSql.indexOf('`', sqlStart);
    const sql = clientSql.slice(start + 1, clientSql.indexOf('`', start + 1));
    const plan = (await DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(NOW - MATCH_WINDOW_SECONDS, 300).all<{ detail: string }>()).results.map((r) => r.detail);
    expect(plan[0]).toMatch(/^SEARCH a USING INDEX idx_articles_raw_published_at \(published_at>\?\)/);
    expect(plan.some((d) => /^SCAN /.test(d))).toBe(false);
  });

  it('offers a 45-hour-old event that 40 newer events pushed out of the old 30-event window, and links on a match', async () => {
    const src = await addSource();
    const kagi = await addEventWithArticle(src, 'Kagi Launches Public Beta of Kagi Mail', 'Google alternative Kagi launches an email service', NOW - 45 * 3600);
    for (let i = 0; i < 40; i++) {
      await addEventWithArticle(src, `Unrelated gadget review number ${i}`, `Gadget review ${i}`, NOW - 3600 - i * 60);
    }
    const article = await newArticle(src, 'Google search alternative Kagi launches Gmail rival', NOW);
    vi.spyOn(geminiModule, 'generateEnrichment').mockResolvedValue({
      summary: 'Kagi launched a mail service.', topics: ['Email'], events: [{ title: 'Kagi Launches Kagi Mail Public Beta', description: 'Kagi opened its mail beta.', severity: 'medium' }],
    } as any);
    const match = vi.spyOn(geminiModule, 'matchEventToCluster').mockImplementation(async (_env, _ev, candidates) => ({ match: true, event_id: candidates[0].id }));

    await processArticle(createMockEnv({ DB, CACHE: createMockKVNamespace() }), article);

    expect(match).toHaveBeenCalledTimes(1);
    const offered = match.mock.calls[0][2];
    expect(offered.map((c) => c.id)).toEqual([kagi]);
    const links = (await DB.prepare('SELECT event_id FROM article_events WHERE article_raw_id = ?1').bind(article.id).all<{ event_id: number }>()).results;
    expect(links).toEqual([{ event_id: kagi }]);
  });

  it('makes no match call when no window event shares the story, and starts a new event', async () => {
    const src = await addSource();
    for (let i = 0; i < 10; i++) await addEventWithArticle(src, `Unrelated gadget review number ${i}`, `Gadget review ${i}`, NOW - 3600);
    const article = await newArticle(src, 'Polymarket sues Utah, says gambling ban violates First Amendment speech rights', NOW);
    const enrichment = vi.spyOn(geminiModule, 'generateEnrichment').mockResolvedValue({
      summary: 'Polymarket sued Utah.', topics: [], events: [{ title: 'Polymarket sues Utah over gambling ban', description: 'Lawsuit.', severity: 'medium' }],
    } as any);
    const match = vi.spyOn(geminiModule, 'matchEventToCluster');

    await processArticle(createMockEnv({ DB, CACHE: createMockKVNamespace() }), article);

    // One Gemini request for the article instead of two.
    expect(enrichment).toHaveBeenCalledTimes(1);
    expect(match).not.toHaveBeenCalled();
    const event = await DB.prepare(
      'SELECT e.title FROM article_events ae JOIN events e ON e.id = ae.event_id WHERE ae.article_raw_id = ?1'
    ).bind(article.id).first<{ title: string }>();
    expect(event).toEqual({ title: 'Polymarket sues Utah over gambling ban' });
  });

  it('a backlog article is matched against the window before its own publication time', async () => {
    const src = await addSource();
    const old = NOW - 5 * 86400;
    const ladybird = await addEventWithArticle(src, 'Ladybird Browser Alpha Launch', 'Ladybird, the first new browser engine in years, is now available to test', old - 20 * 3600);
    const article = await newArticle(src, "Ladybird browser's first downloadable alpha is surprisingly capable", old);
    vi.spyOn(geminiModule, 'generateEnrichment').mockResolvedValue({
      summary: 'Ladybird alpha.', topics: [], events: [{ title: 'Ladybird Browser Alpha Release', description: 'Alpha released.', severity: 'low' }],
    } as any);
    const match = vi.spyOn(geminiModule, 'matchEventToCluster').mockResolvedValue({ match: false, event_id: null });

    await processArticle(createMockEnv({ DB, CACHE: createMockKVNamespace() }), article);

    expect(match.mock.calls[0][2].map((c) => c.id)).toEqual([ladybird]);
  });
});
