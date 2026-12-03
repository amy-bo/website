-- amybo.org (not Events&I): remote access (src/remote/activity.ts). Idempotent.
--
-- remote_actions: who changed what on a Pi through its remote address (Martin, 3 Dec: "changes made in the Pioreactor UI
-- must show in the logs as made by his username"). The Pi's audit proxy, in front of the guarded UI, sends one row per
-- state-changing request with the signed-in Cloudflare Access email (verified against Access's keys on the Pi), and also
-- writes it into the Pioreactor's own experiment log. Shown only on /admin/remote/activity/. Deleted by the cron Worker
-- 30 days after the experiment's last day (rows for no known experiment after 180 days).
CREATE TABLE IF NOT EXISTS remote_actions (
	id INTEGER PRIMARY KEY,
	hostname TEXT NOT NULL,
	email TEXT NOT NULL,
	at TEXT NOT NULL,
	method TEXT NOT NULL,
	path TEXT NOT NULL,
	summary TEXT NOT NULL,
	unit TEXT,
	experiment TEXT,
	status INTEGER,
	verified INTEGER NOT NULL DEFAULT 0,
	received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS remote_actions_host_at ON remote_actions (hostname, at);
CREATE INDEX IF NOT EXISTS remote_actions_email ON remote_actions (email);
