/// <reference types="vite/client" />
/** Semantic index against isolated local D1, with fake Workers AI and Vectorize. */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import {
  EMBED_BATCH,
  INDEX_RETENTION_SECONDS,
  embeddingText,
  semanticIndexEnabled,
  updateSemanticIndex,
} from '../src/tasks/semantic-index';
import { runPipeline } from '../src/tasks/orchestrator';
import type { Env } from '../src/types';
import { createMockEnv, createMockKVNamespace } from './setup';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;
const NOW = 1_800_000_000;

function fakes(options: { failUpsert?: boolean } = {}) {
  const stored = new Set<string>();
  const ai = { run: vi.fn(async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => [0.1, 0.2]) })) };
  const index = {
    upsert: vi.fn(async (vectors: { id: string }[]) => {
      if (options.failUpsert) throw new Error('vectorize down');
      for (const v of vectors) stored.add(v.id);
    }),
    deleteByIds: vi.fn(async (ids: string[]) => {
      for (const id of ids) stored.delete(id);
    }),
  };
  const env = createMockEnv({
    DB,
    AI: ai as unknown as Env['AI'],
    ARTICLE_INDEX: index as unknown as Env['ARTICLE_INDEX'],
    SEMANTIC_INDEX_ENABLED: 'true',
  });
  return { env, ai, index, stored };
}

async function addArticle(id: number, publishedAt: number, status = 'processed'): Promise<void> {
  await DB.prepare(
    `INSERT INTO articles_raw (id, external_id, source_id, title, summary, url, published_at, fetched_at, status, created_at)
     VALUES (?1, ?2, 1, ?3, '<p>Short summary</p>', ?4, ?5, ?5, ?6, ?5)`
  )
    .bind(id, `ext-${id}`, `Article ${id}`, `https://example.com/${id}`, publishedAt, status)
    .run();
}

async function indexedIds(): Promise<number[]> {
  const rows = await DB.prepare('SELECT article_raw_id AS id FROM article_embeddings ORDER BY 1').all<{ id: number }>();
  return (rows.results ?? []).map((r) => r.id);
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
  await DB.prepare('DELETE FROM article_embeddings').run();
  await DB.prepare('DELETE FROM articles_raw').run();
  await DB.prepare("INSERT OR IGNORE INTO sources (id, name, base_url, source_type) VALUES (1, 'Test', 'https://example.com', 'rss')").run();
});

describe('updateSemanticIndex', () => {
  it('embeds only processed articles inside the window, once', async () => {
    await addArticle(1, NOW - 60);
    await addArticle(2, NOW - 60, 'pending');
    await addArticle(3, NOW - 60, 'filtered');
    await addArticle(4, NOW - INDEX_RETENTION_SECONDS - 60);
    const { env, ai, stored } = fakes();

    expect(await updateSemanticIndex(env, DB, NOW)).toEqual({ embedded: 1, pruned: 0 });
    expect([...stored]).toEqual(['1']);
    expect(await indexedIds()).toEqual([1]);

    expect(await updateSemanticIndex(env, DB, NOW)).toEqual({ embedded: 0, pruned: 0 });
    expect(ai.run).toHaveBeenCalledTimes(1);
  });

  it('takes the newest articles first, one batch per run', async () => {
    for (let id = 1; id <= EMBED_BATCH + 2; id++) await addArticle(id, NOW - 10_000 + id);
    const { env } = fakes();

    expect((await updateSemanticIndex(env, DB, NOW)).embedded).toBe(EMBED_BATCH);
    expect(await indexedIds()).not.toContain(1);
    expect((await updateSemanticIndex(env, DB, NOW)).embedded).toBe(2);
    expect(await indexedIds()).toContain(1);
  });

  it('removes articles that have left the window', async () => {
    await addArticle(1, NOW - 60);
    const { env, stored } = fakes();
    await updateSemanticIndex(env, DB, NOW);

    const later = NOW + INDEX_RETENTION_SECONDS;
    expect(await updateSemanticIndex(env, DB, later)).toEqual({ embedded: 0, pruned: 1 });
    expect(stored.size).toBe(0);
    expect(await indexedIds()).toEqual([]);
  });

  it('records nothing when the upsert fails, so the next run retries', async () => {
    await addArticle(1, NOW - 60);
    await expect(updateSemanticIndex(fakes({ failUpsert: true }).env, DB, NOW)).rejects.toThrow('vectorize down');
    expect(await indexedIds()).toEqual([]);
    expect((await updateSemanticIndex(fakes().env, DB, NOW)).embedded).toBe(1);
  });

  it('is off unless the switch and both bindings are present', async () => {
    await addArticle(1, NOW - 60);
    const { env, ai } = fakes();
    const off = { ...env, SEMANTIC_INDEX_ENABLED: 'false' };

    expect(semanticIndexEnabled(off)).toBe(false);
    expect(semanticIndexEnabled({ ...env, AI: undefined })).toBe(false);
    expect(semanticIndexEnabled({ ...env, ARTICLE_INDEX: undefined })).toBe(false);
    expect(await updateSemanticIndex(off, DB, NOW)).toEqual({ embedded: 0, pruned: 0 });
    expect(ai.run).not.toHaveBeenCalled();
  });
});

describe('semantic index in the scheduled run', () => {
  async function runOnce(env: Env) {
    await DB.prepare('UPDATE sources SET active = 0').run();
    await runPipeline({ ...env, CACHE: createMockKVNamespace() });
    const row = await DB.prepare(
      "SELECT status, result FROM pipeline_jobs WHERE job_type = 'pipeline-run' ORDER BY id DESC LIMIT 1"
    ).first<{ status: string; result: string }>();
    return { status: row!.status, summary: JSON.parse(row!.result) };
  }

  it('records what was indexed in the run summary', async () => {
    await addArticle(1, Math.floor(Date.now() / 1000) - 60);
    const run = await runOnce(fakes().env);
    expect(run.summary.semantic_index).toEqual({ embedded: 1, pruned: 0 });
  });

  it('never fails the run when indexing fails', async () => {
    await addArticle(1, Math.floor(Date.now() / 1000) - 60);
    const run = await runOnce(fakes({ failUpsert: true }).env);
    expect(run.status).toBe('completed');
    expect(run.summary.semantic_index).toBeNull();
  });
});

describe('embeddingText', () => {
  it('joins title and summary without markup and stays bounded', () => {
    expect(embeddingText('Chips &amp; power', '<p>Supply is <b>short</b></p>')).toBe('Chips & power. Supply is short');
    expect(embeddingText('T', null)).toBe('T');
    expect(embeddingText('x'.repeat(2_000), null)).toHaveLength(1_000);
  });
});
