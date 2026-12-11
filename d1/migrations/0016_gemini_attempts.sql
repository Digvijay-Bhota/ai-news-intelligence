-- Migration 0016: Gemini attempt telemetry
--
-- One row per actual outbound Gemini request: retries, fallback models and
-- the escalation attempt included. Written best-effort by
-- workers/src/tasks/gemini-telemetry.ts, once per cron run or HTTP request, as
-- a single D1 batch that also prunes rows older than 30 Pacific days.
-- Off by default: the Worker writes only when GEMINI_TELEMETRY_ENABLED = 'true'.
--
-- Holds no prompt, article, model output, API key or error text. Token columns
-- are NULL when Gemini did not report them (never 0 for unknown).
--
-- pacific_date is the attempt's start date in America/Los_Angeles, the
-- boundary at which Gemini per-day quotas reset. SQLite has no time-zone
-- database, so the Worker computes it at write time.
--
-- id is a plain rowid (no AUTOINCREMENT, which would add a sqlite_sequence
-- write per insert). The single covering index serves the per-day report and
-- the prune; any index adds one written row per insert regardless of width.
--
-- Same definition as d1/schema.sql. IF NOT EXISTS makes it safe to re-run.
-- Not applied to production by this change.

CREATE TABLE IF NOT EXISTS gemini_attempts (
  id INTEGER PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  task TEXT NOT NULL,
  model TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  pacific_date TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  http_status INTEGER,
  error_class TEXT,
  outcome TEXT NOT NULL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  total_tokens INTEGER,
  thoughts_tokens INTEGER,
  is_escalation INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_gemini_attempts_day ON gemini_attempts(
  pacific_date, task, model, outcome, is_escalation, http_status, error_class,
  prompt_tokens, completion_tokens, total_tokens, thoughts_tokens
);
