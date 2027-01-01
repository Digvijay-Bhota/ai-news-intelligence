/**
 * Semantic index: one embedding per processed article, kept in Vectorize, for
 * search by meaning. Nothing reads the index yet.
 *
 * Runs at the end of each scheduled run. Each run drops articles older than the
 * retention window and embeds the newest articles that are not in the index yet,
 * so the first runs after it is switched on backfill the window by themselves.
 *
 * `article_embeddings` (migration 0022) records what is in the index. The vector
 * is written or deleted first and the row second, so a run that stops between
 * the two repeats the work later: upsert and delete are both safe to repeat.
 */

import type { Env } from '../types';
import { stripHtml } from '../utils/html-entities';

/** 384 dimensions, at most 512 input tokens. The index must be created with the same size. */
export const EMBEDDING_MODEL = '@cf/baai/bge-small-en-v1.5';
/** Vectors made with different pooling cannot be compared: search must use this too. */
export const EMBEDDING_POOLING = 'cls';
/** Articles published longer ago than this leave the index (free-plan storage limit). */
export const INDEX_RETENTION_SECONDS = 90 * 86400;
/** Per run. Small, because a Cron Trigger on Workers Free has little CPU time. */
export const EMBED_BATCH = 50;
export const PRUNE_BATCH = 100;
/** About 250 tokens of English, well inside the model's limit. */
const MAX_TEXT_LENGTH = 1_000;

export interface SemanticIndexResult {
  embedded: number;
  pruned: number;
}

interface PendingArticle {
  id: number;
  title: string;
  summary: string | null;
  published_at: number;
}

export function semanticIndexEnabled(env: Env): boolean {
  return env.SEMANTIC_INDEX_ENABLED === 'true' && !!env.AI && !!env.ARTICLE_INDEX;
}

export function embeddingText(title: string, summary: string | null): string {
  return [stripHtml(title ?? ''), stripHtml(summary ?? '')]
    .filter(Boolean)
    .join('. ')
    .slice(0, MAX_TEXT_LENGTH);
}

/**
 * `db` is passed in so the pipeline can count these statements. Uses at most
 * four D1 statements, one AI request and two Vectorize requests.
 */
export async function updateSemanticIndex(env: Env, db: D1Database, nowSeconds: number): Promise<SemanticIndexResult> {
  const result: SemanticIndexResult = { embedded: 0, pruned: 0 };
  const ai = env.AI;
  const index = env.ARTICLE_INDEX;
  if (!semanticIndexEnabled(env) || !ai || !index) return result;
  const cutoff = nowSeconds - INDEX_RETENTION_SECONDS;

  const expired = await db
    .prepare('SELECT article_raw_id AS id FROM article_embeddings WHERE published_at < ?1 LIMIT ?2')
    .bind(cutoff, PRUNE_BATCH)
    .all<{ id: number }>();
  const expiredIds = (expired.results ?? []).map((row) => row.id);
  if (expiredIds.length > 0) {
    await index.deleteByIds(expiredIds.map(String));
    await db
      .prepare('DELETE FROM article_embeddings WHERE article_raw_id IN (SELECT value FROM json_each(?1))')
      .bind(JSON.stringify(expiredIds))
      .run();
    result.pruned = expiredIds.length;
  }

  // `+a.status` keeps SQLite off the status index, which would read every processed
  // article ever stored; the published_at index reads only the retention window.
  const pending = await db
    .prepare(
      `SELECT a.id, a.title, a.summary, a.published_at FROM articles_raw a
       WHERE a.published_at >= ?1 AND +a.status = 'processed'
         AND NOT EXISTS (SELECT 1 FROM article_embeddings e WHERE e.article_raw_id = a.id)
       ORDER BY a.published_at DESC
       LIMIT ?2`
    )
    .bind(cutoff, EMBED_BATCH)
    .all<PendingArticle>();
  const articles = pending.results ?? [];
  if (articles.length === 0) return result;

  const response = (await ai.run(EMBEDDING_MODEL, {
    text: articles.map((a) => embeddingText(a.title, a.summary)),
    pooling: EMBEDDING_POOLING,
  })) as { data?: number[][] };
  const vectors = response.data;
  if (!vectors || vectors.length !== articles.length) {
    throw new Error(`Embedding count mismatch: expected ${articles.length}, got ${vectors?.length ?? 0}`);
  }

  await index.upsert(articles.map((a, i) => ({ id: String(a.id), values: vectors[i]! })));
  await db
    .prepare(
      `INSERT OR REPLACE INTO article_embeddings (article_raw_id, published_at, embedded_at)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.published_at'), ?2 FROM json_each(?1)`
    )
    .bind(JSON.stringify(articles.map((a) => ({ id: a.id, published_at: a.published_at }))), nowSeconds)
    .run();
  result.embedded = articles.length;
  return result;
}
