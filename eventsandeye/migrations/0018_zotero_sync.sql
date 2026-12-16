-- amybo.org (not Events&I): automatic Zotero sync of closed-access papers (src/zotero/). Martin, 9 Dec 2026: "this needs
-- to be a one-time thing, people shouldn't have to remember to drag across their papers, it should just sync
-- automatically until they tell it to stop syncing automatically."
--
-- A person pastes a read-only Zotero key once at amybo.org/zotero/sync/. The cron Worker then copies the details (never
-- the files) of every paper in their My Library collection "AMYBO closed" into the AMYBO group library, tagged
-- "Closed Access", until they press Stop or delete the key at zotero.org.

-- zotero_people: one row per Zotero user. key_enc is the key, AES-GCM encrypted with the ZOTERO_KEY_SECRET secret; it
-- and key_hash are set to NULL the moment syncing stops, so a stopped person's key is not kept at all.
-- status: active | stopped (they pressed Stop) | revoked (Zotero answered 403: key deleted or changed) | no-collection
-- lib_version: the person's library version everything up to which has been synced (Zotero's `since`).
-- pending: JSON array of top-level item keys still to sync (a run that ran out of its request budget carries on later).
CREATE TABLE IF NOT EXISTS zotero_people (
	user_id INTEGER PRIMARY KEY,
	username TEXT,
	display_name TEXT,
	key_enc TEXT,
	key_hash TEXT,
	stop_hash TEXT,
	collection_key TEXT,
	status TEXT NOT NULL,
	stop_reason TEXT,
	lib_version INTEGER NOT NULL DEFAULT 0,
	target_version INTEGER,
	pending TEXT,
	next_due INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	last_ok_at TEXT,
	last_error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS zotero_people_key_hash ON zotero_people (key_hash) WHERE key_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS zotero_people_stop_hash ON zotero_people (stop_hash) WHERE stop_hash IS NOT NULL;

-- zotero_items: each source paper and its group copy. state: synced | removed (taken out of the collection: the group
-- copy stays, and is no longer updated) | skipped (reason says why, e.g. already in the group but not linked) |
-- group-deleted (someone deleted the group copy: never recreated). notes: JSON {source note key: group note key};
-- annot_note: the group note holding the paper's highlights and comments; children: JSON array of the source item's
-- child keys (attachments and notes), so a changed annotation finds its paper; pushed_tags: the source tags last
-- written, so a tag the person removes is removed from the group copy too, while tags added in the group stay.
CREATE TABLE IF NOT EXISTS zotero_items (
	user_id INTEGER NOT NULL,
	source_key TEXT NOT NULL,
	group_key TEXT,
	state TEXT NOT NULL,
	reason TEXT,
	title TEXT,
	notes TEXT,
	annot_note TEXT,
	children TEXT,
	pushed_tags TEXT,
	payload_hash TEXT,
	synced_at TEXT,
	removed_at TEXT,
	PRIMARY KEY (user_id, source_key)
);
CREATE INDEX IF NOT EXISTS zotero_items_group ON zotero_items (group_key);

-- zotero_group_index: the group library's top-level items and notes (never attachments), kept up to date with
-- `since`, so a run can find an existing linked copy (owl:sameAs on either side) without reading the whole group.
CREATE TABLE IF NOT EXISTS zotero_group_index (
	group_key TEXT PRIMARY KEY,
	version INTEGER NOT NULL,
	parent TEXT,
	item_type TEXT NOT NULL,
	doi TEXT,
	title_key TEXT,
	same_as TEXT,
	trashed INTEGER NOT NULL DEFAULT 0,
	data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS zotero_group_index_doi ON zotero_group_index (doi) WHERE doi IS NOT NULL;
CREATE INDEX IF NOT EXISTS zotero_group_index_parent ON zotero_group_index (parent) WHERE parent IS NOT NULL;

-- zotero_meta: group_version (the index is complete up to it), pause_until (Zotero asked us to back off, epoch ms),
-- group_error (the group key failed; the admin has been told).
CREATE TABLE IF NOT EXISTS zotero_meta (name TEXT PRIMARY KEY, value TEXT);

-- zotero_log: what happened, for the admin: started, stopped, revoked, removed from the collection, skipped, errors.
CREATE TABLE IF NOT EXISTS zotero_log (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	at TEXT NOT NULL,
	user_id INTEGER,
	kind TEXT NOT NULL,
	detail TEXT
);

-- zotero_attempts: key checks per keyed hash of the IP address and hour, to stop the page being used to hammer Zotero.
CREATE TABLE IF NOT EXISTS zotero_attempts (ip_key TEXT NOT NULL, hour INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (ip_key, hour));
