-- amybo.org (not Events&I): "I'm adding papers" for the Zotero sync (src/zotero/server.ts, postWake). Martin, 10 Dec 2026.
-- A person's bookmarkable wake link makes them due at once and active (checked every 5 minutes for the next hour).
--
-- wake_hash: SHA-256 of the person's wake token (made at Start syncing, shown once; it can only wake, never stop or
-- read anything). Set to NULL when they stop. woken_at: epoch ms of the last wake, so a person can wake at most once a
-- minute.
ALTER TABLE zotero_people ADD COLUMN wake_hash TEXT;
ALTER TABLE zotero_people ADD COLUMN woken_at INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS zotero_people_wake_hash ON zotero_people (wake_hash) WHERE wake_hash IS NOT NULL;
