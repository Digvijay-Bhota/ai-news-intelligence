-- Which articles have an embedding in the Vectorize index (semantic search).
--
-- The vectors themselves live in Vectorize; this table lets the hourly run find
-- articles that are not indexed yet and the ones old enough to remove.
-- Adds a table and an index only. Safe to re-run.

CREATE TABLE IF NOT EXISTS article_embeddings (
  article_raw_id INTEGER PRIMARY KEY REFERENCES articles_raw(id) ON DELETE CASCADE,
  published_at INTEGER NOT NULL,
  embedded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_article_embeddings_published_at ON article_embeddings(published_at);
