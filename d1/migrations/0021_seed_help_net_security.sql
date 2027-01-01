-- Add Help Net Security, a cybersecurity news feed.
--
-- Checked on 2027-01-01: robots.txt disallows nothing and names no AI crawler,
-- and the feed is small (10 items, short excerpts that link to the article).
-- No usage terms for the feed were found. The feed has not yet been fetched by
-- the ingestion Worker itself; a block would open this source's breaker.
--
-- An existing source with the same name is left as it is. Safe to re-run.
-- To stop fetching it, set active = 0; never delete the row.

INSERT OR IGNORE INTO sources (name, feed_url, base_url, source_type, active) VALUES
  ('Help Net Security', 'https://www.helpnetsecurity.com/feed/', 'https://www.helpnetsecurity.com', 'rss', 1);
