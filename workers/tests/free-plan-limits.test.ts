/// <reference types="vite/client" />
/** What keeps a busy day inside the free plan: bounded queries and cached lookups. */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { createDbClient } from '../src/db/client';
import { findRelatedEvents } from '../src/utils/related-events';
import type { Env } from '../src/types';
import { createMockEnv } from './setup';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;

async function addArticle(id: number, title: string, publishedAt: number): Promise<void> {
  await DB.prepare(
    `INSERT INTO articles_raw (id, external_id, source_id, title, summary, url, published_at, fetched_at, status, created_at)
     VALUES (?1, ?2, 1, ?3, 'S', ?4, ?5, 100, 'processed', 100)`
  ).bind(id, `ext-${id}`, title, `https://example.com/${id}`, publishedAt).run();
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

describe('listArticles', () => {
  it('pages newest first and can keep a text match to the newest articles', async () => {
    await addArticle(1, 'chip story old', 300);
    await addArticle(2, 'other', 100);
    await addArticle(3, 'chip story new', 200);
    const db = createDbClient(createMockEnv({ DB }));

    const all = await db.listArticles({ status: 'processed' });
    expect(all.articles.map((a) => a.id)).toEqual([1, 3, 2]);
    expect(all.total).toBe(3);

    const recent = await db.listArticles({ status: 'processed', q: 'chip', newest: 2 });
    expect(recent.articles.map((a) => a.id)).toEqual([3]);
    expect(recent.total).toBe(1);
  });
});

describe('related stories cache', () => {
  it('asks Vectorize once for the same event', async () => {
    await addArticle(1, 'A', 100);
    await DB.batch([
      DB.prepare("INSERT INTO events (id, event_hash, title, status) VALUES (1, 'e1', 'Story', 'active')"),
      DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (1, 1)'),
      DB.prepare('INSERT INTO article_embeddings (article_raw_id, published_at, embedded_at) VALUES (1, 100, 100)'),
    ]);
    const store = new Map<string, string>();
    const queryById = vi.fn(async () => ({ matches: [] }));
    const env = createMockEnv({
      DB,
      CACHE: {
        get: async (key: string) => store.get(key) ?? null,
        put: async (key: string, value: string) => void store.set(key, value),
      } as unknown as KVNamespace,
      AI: { run: vi.fn() } as unknown as Env['AI'],
      ARTICLE_INDEX: { queryById } as unknown as Env['ARTICLE_INDEX'],
      SEMANTIC_INDEX_ENABLED: 'true',
    });

    expect(await findRelatedEvents(env, 'e1')).toEqual([]);
    expect(await findRelatedEvents(env, 'e1')).toEqual([]);
    expect(queryById).toHaveBeenCalledTimes(1);
  });
});
