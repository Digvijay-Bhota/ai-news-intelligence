/// <reference types="vite/client" />
/** Event search against isolated local D1, with fake Workers AI and Vectorize. */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import {
  QUERY_PREFIX,
  searchEvents,
  SEARCH_MAX_PER_WINDOW,
  WORD_MATCH_DAILY_MAX,
  WORD_MATCH_RATE_ENDPOINT,
} from '../src/utils/search-events';
import { route } from '../src/router';
import type { Env } from '../src/types';
import { createMockEnv } from './setup';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;

function envWith(matches: { id: string; score: number }[] | Error) {
  const run = vi.fn(async () => ({ data: [[0.1, 0.2]] }));
  const query = vi.fn(async () => {
    if (matches instanceof Error) throw matches;
    return { matches };
  });
  const env = createMockEnv({
    DB,
    AI: { run } as unknown as Env['AI'],
    ARTICLE_INDEX: { query } as unknown as Env['ARTICLE_INDEX'],
    SEMANTIC_INDEX_ENABLED: 'true',
  });
  return { env, run };
}

/** One article per event, with the same number as the event. */
async function addStory(id: number, title: string): Promise<void> {
  await DB.batch([
    DB.prepare(
      `INSERT INTO articles_raw (id, external_id, source_id, title, summary, url, published_at, fetched_at, status, created_at)
       VALUES (?1, ?2, 1, 'A', 'S', ?3, 100, 100, 'processed', 100)`
    ).bind(id, `ext-${id}`, `https://example.com/${id}`),
    DB.prepare("INSERT INTO events (id, event_hash, title, status) VALUES (?1, ?2, ?3, 'active')").bind(id, `e${id}`, title),
    DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?1)').bind(id),
  ]);
}

beforeAll(async () => {
  const statements = schemaSql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
  for (const statement of statements) await DB.prepare(statement).run();
});

beforeEach(async () => {
  for (const table of ['article_events', 'events', 'articles_raw', 'rate_limit_logs']) await DB.prepare(`DELETE FROM ${table}`).run();
  await DB.prepare("INSERT OR IGNORE INTO sources (id, name, base_url, source_type) VALUES (1, 'Test', 'https://example.com', 'rss')").run();
  await addStory(1, 'Chip export rules tighten');
  await addStory(2, 'A new phone');
});

describe('searchEvents', () => {
  it('ranks by meaning and drops weak matches', async () => {
    const { env, run } = envWith([
      { id: '2', score: 0.82 },
      { id: '1', score: 0.9 },
    ]);
    const outcome = await searchEvents(env, 'semiconductors');
    expect(outcome.mode).toBe('meaning');
    expect(outcome.results.map((r) => r.event_hash)).toEqual(['e1', 'e2']);
    expect(run).toHaveBeenCalledWith(expect.any(String), { text: [`${QUERY_PREFIX}semiconductors`], pooling: 'cls' });

    const weak = await searchEvents(envWith([{ id: '1', score: 0.2 }]).env, 'semiconductors');
    expect(weak).toEqual({ mode: 'keyword', results: [] });
  });

  it('drops a result far below the best one, but keeps the same score when it is the best', async () => {
    const strong = await searchEvents(
      envWith([
        { id: '1', score: 0.75 },
        { id: '2', score: 0.62 },
      ]).env,
      'semiconductors'
    );
    expect(strong.results.map((r) => r.event_hash)).toEqual(['e1']);

    const modest = await searchEvents(envWith([{ id: '2', score: 0.62 }]).env, 'phones');
    expect(modest.results.map((r) => r.event_hash)).toEqual(['e2']);
  });

  it('falls back to words in the title when Vectorize fails', async () => {
    const outcome = await searchEvents(envWith(new Error('down')).env, 'chip');
    expect(outcome.mode).toBe('keyword');
    expect(outcome.results.map((r) => r.event_hash)).toEqual(['e1']);
  });

  it('treats % and _ as ordinary characters', async () => {
    const outcome = await searchEvents(envWith([]).env, '%%');
    expect(outcome.results).toEqual([]);
  });

  it('stops the word match at the daily cap but still answers by meaning', async () => {
    const day = Math.floor(Date.now() / 1000 / 86_400) * 86_400;
    await DB.prepare(
      "INSERT INTO rate_limit_logs (identifier, endpoint, window_start, request_count) VALUES ('global', ?1, ?2, ?3)"
    )
      .bind(WORD_MATCH_RATE_ENDPOINT, day, WORD_MATCH_DAILY_MAX)
      .run();

    await expect(searchEvents(envWith([]).env, 'chip')).rejects.toMatchObject({ status: 429 });
    const outcome = await searchEvents(envWith([{ id: '1', score: 0.9 }]).env, 'chip');
    expect(outcome.mode).toBe('meaning');
  });

  it('limits one visitor to fewer searches than other public reads', async () => {
    const { env } = envWith([{ id: '1', score: 0.9 }]);
    const search = () =>
      route(
        new Request('https://example.com/api/v1/search?q=chip', { headers: { 'CF-Connecting-IP': '203.0.113.9' } }),
        env
      );
    for (let i = 0; i < SEARCH_MAX_PER_WINDOW; i++) expect((await search()).status).toBe(200);
    expect((await search()).status).toBe(429);
  });
});
