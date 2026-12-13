-- Migration 0018: suggestion box
--
-- One row per POST /api/v1/suggestions. Stores only what was typed: the
-- message (HTML tags stripped, 5 to 500 characters) and its kind. No IP
-- address, email, user id, user agent or token is stored in this table.
-- (The shared per-client rate limiter, rate_limit_logs, is unchanged.)
--
-- kind is one of 'idea', 'bug', 'other'; the Worker validates it before the
-- insert. id is a plain rowid (no AUTOINCREMENT). No index: the table is only
-- written by the API and read by hand.
--
-- Same definition as d1/schema.sql. IF NOT EXISTS makes it safe to re-run.
-- Not applied to production by this change.

CREATE TABLE IF NOT EXISTS suggestions (
  id INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  message TEXT NOT NULL,
  kind TEXT NOT NULL
);
