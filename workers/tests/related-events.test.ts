/// <reference types="vite/client" />
/** Related stories against isolated local D1, with a fake Vectorize. */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { findRelatedEvents } from '../src/utils/related-events';
import type { Env } from '../src/types';
import { createMockEnv } from './setup';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;

function envWith(queryById: (id: string) => Promise<{ matches: { id: string; score: number }[] }>) {
  const spy = vi.fn(queryById);
  const env = createMockEnv({
    DB,
    AI: { run: vi.fn() } as unknown as Env['AI'],
    ARTICLE_INDEX: { queryById: spy } as unknown as Env['ARTICLE_INDEX'],
    SEMANTIC_INDEX_ENABLED: 'true',
  });
  return { env, queryById: spy };
}

/** One article per event, indexed, with the same number as the event. */
async function addStory(id: number, status = 'active'): Promise<void> {
  await DB.batch([
    DB.prepare(
      `INSERT INTO articles_raw (id, external_id, source_id, title, summary, url, published_at, fetched_at, status, created_at)
       VALUES (?1, ?2, 1, 'A', 'S', ?3, 100, 100, 'processed', 100)`
    ).bind(id, `ext-${id}`, `https://example.com/${id}`),
    DB.prepare('INSERT INTO events (id, event_hash, title, status) VALUES (?1, ?2, ?3, ?4)').bind(id, `e${id}`, `Story ${id}`, status),
    DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?1)').bind(id),
    DB.prepare('INSERT INTO article_embeddings (article_raw_id, published_at, embedded_at) VALUES (?1, 100, 100)').bind(id),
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
  for (const table of ['article_embeddings', 'article_events', 'events', 'articles_raw']) {
    await DB.prepare(`DELETE FROM ${table}`).run();
  }
  await DB.prepare("INSERT OR IGNORE INTO sources (id, name, base_url, source_type) VALUES (1, 'Test', 'https://example.com', 'rss')").run();
});

describe('findRelatedEvents', () => {
  it('orders other events by score and drops itself, weak and false matches', async () => {
    await addStory(1);
    await addStory(2);
    await addStory(3);
    await addStory(4);
    await addStory(5, 'false_positive');
    const { env } = envWith(async () => ({
      matches: [
        { id: '1', score: 1 },
        { id: '3', score: 0.8 },
        { id: '2', score: 0.9 },
        { id: '4', score: 0.4 },
        { id: '5', score: 0.95 },
      ],
    }));

    const related = await findRelatedEvents(env, 'e1');
    expect(related?.map((r) => r.event_hash)).toEqual(['e2', 'e3']);
  });

  it('returns null for an unknown event', async () => {
    const { env, queryById } = envWith(async () => ({ matches: [] }));
    expect(await findRelatedEvents(env, 'nope')).toBeNull();
    expect(queryById).not.toHaveBeenCalled();
  });

  it('returns nothing when Vectorize fails', async () => {
    await addStory(1);
    const { env } = envWith(async () => {
      throw new Error('vectorize down');
    });
    expect(await findRelatedEvents(env, 'e1')).toEqual([]);
  });
});
