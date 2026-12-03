-- amybo.org (not Events&I): remote access (src/remote/). Class codes, public user names and sign-up attempts.
-- Applied once by `wrangler d1 migrations apply` (the ALTER TABLE lines cannot run twice).
--
-- public_name: the name a person chose to be shown to others on the experiment and in the bioreactor's own log, in
-- place of their email address (Martin, 3 Dec). name_key is its lower-case form: unique, so two people never share one.
-- via_code: the class code they signed up with, if any.
ALTER TABLE remote_applications ADD COLUMN public_name TEXT;
ALTER TABLE remote_applications ADD COLUMN name_key TEXT;
ALTER TABLE remote_applications ADD COLUMN via_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS remote_applications_name_key ON remote_applications (name_key) WHERE name_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS remote_applications_via_code ON remote_applications (via_code);

-- remote_class_codes: a code in the sign-up link (amy.bo/remote?CODE). While it is valid (not revoked, not past
-- expires_on, and its experiment is open), signing up with it is immediate: no approval by hand. One live code per
-- experiment: making a new one revokes the old.
CREATE TABLE IF NOT EXISTS remote_class_codes (
	code TEXT PRIMARY KEY,
	experiment_id INTEGER NOT NULL,
	expires_on TEXT NOT NULL,
	created_at TEXT NOT NULL,
	revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS remote_class_codes_experiment ON remote_class_codes (experiment_id);

-- remote_join_attempts: wrong class codes, to limit guessing. ip_key is a keyed hash of the address, never the address
-- itself. Rows are deleted after a day by the cron Worker.
CREATE TABLE IF NOT EXISTS remote_join_attempts (
	id INTEGER PRIMARY KEY,
	ip_key TEXT NOT NULL,
	at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS remote_join_attempts_at ON remote_join_attempts (at);
