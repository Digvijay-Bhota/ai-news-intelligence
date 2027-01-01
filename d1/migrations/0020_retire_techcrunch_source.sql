-- Stop fetching TechCrunch.
--
-- Its feed has answered HTTP 403 to the ingestion Worker since 2026-11-13.
-- Its robots.txt also disallows named AI crawlers, which is the bar migration
-- 0017 used to pick sources, and its RSS terms allow showing only the content
-- provided in the feed, with attribution. So the block is not worked around.
--
-- The row is kept because stored articles reference it. Safe to re-run.
-- To fetch it again (with the publisher's permission), set active = 1.

UPDATE sources
SET active = 0, updated_at = unixepoch()
WHERE name = 'TechCrunch' AND active <> 0;
