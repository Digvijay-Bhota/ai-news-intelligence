-- Migration 0019: reactions on stories and community posts
--
-- One reaction per (target_type, target_id, user_id). A visitor changes it by
-- overwriting the row and removes it by deleting the row.
--   target_type 'story': target_id is events.event_hash; reaction is one of
--                        insightful, important, watching, skeptical.
--   target_type 'post':  target_id is community_posts.id (a post or a reply);
--                        reaction is one of like, dislike.
-- The closed sets are enforced by the CHECK below and again by the Worker.
-- target_id has no foreign key (it points at two different tables); the Worker
-- checks that the target exists before a write. user_id references users(id),
-- so the Worker creates the users row first (same as the other community writes).
--
-- WITHOUT ROWID: the primary key b-tree holds the whole row, so a write touches
-- one b-tree, counting per target is a prefix scan of the primary key, and
-- "my reactions on these targets" is a set of point lookups. No secondary index.
--
-- Public counts are never read from this table on a request: the hourly run
-- writes them to KV (see workers/src/utils/reactions.ts).
--
-- Same definition as d1/schema.sql. IF NOT EXISTS makes it safe to re-run.
-- Not applied to production by this change.

CREATE TABLE IF NOT EXISTS reactions (
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reaction TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (target_type, target_id, user_id),
  CHECK (
    (target_type = 'story' AND reaction IN ('insightful', 'important', 'watching', 'skeptical'))
    OR (target_type = 'post' AND reaction IN ('like', 'dislike'))
  )
) WITHOUT ROWID;
