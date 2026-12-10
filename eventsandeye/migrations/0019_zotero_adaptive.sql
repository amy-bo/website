-- amybo.org (not Events&I): adaptive polling for the Zotero sync (src/zotero/sync.ts). Martin, 10 Dec 2026: push (the
-- ZoteroStream Durable Object) is off by default; the 5-minute cron checks a person every 5 minutes while their library
-- is changing (until an hour passes with no change), and hourly otherwise.
--
-- last_change_at: epoch ms of the last check that found a change (Zotero answered 200, not 304: the library version
-- went up). A person whose last_change_at is within ZOTERO_ACTIVE_WINDOW_MINUTES (60) is checked every
-- ZOTERO_ACTIVE_MINUTES (5), everyone else every ZOTERO_IDLE_MINUTES (60). NULL: no change seen yet (idle).
ALTER TABLE zotero_people ADD COLUMN last_change_at INTEGER;
