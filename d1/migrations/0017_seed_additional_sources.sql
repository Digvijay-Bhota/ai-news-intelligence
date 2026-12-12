-- Add three RSS sources so more events can be covered by more than one outlet.
-- Each feed was fetched with the ingestion Worker's own request (a plain
-- fetch(url), no extra headers) on 2026-12-12 and returned HTTP 200 with items,
-- without a redirect. Each site's robots.txt allows the feed path for all user
-- agents and names no AI crawler. See the PR that added this file for the
-- checks, and for the candidates that were skipped and why.
--
-- New rows only: an existing source with the same name is left as it is.
-- Safe to re-run. To stop fetching a source, set active = 0; never delete the
-- row (articles reference it).

INSERT OR IGNORE INTO sources (name, feed_url, base_url, source_type, active) VALUES
  ('The Next Web', 'https://thenextweb.com/feed', 'https://thenextweb.com', 'rss', 1),
  ('SiliconANGLE', 'https://siliconangle.com/feed/', 'https://siliconangle.com', 'rss', 1),
  ('The Decoder', 'https://the-decoder.com/feed/', 'https://the-decoder.com', 'rss', 1);
