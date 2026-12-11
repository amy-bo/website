-- amybo.org (not Events&I): remote access (src/remote/). Idempotent.
--
-- Ending an experiment (Martin: "we'll only use their email addresses for login purposes and will delete them when we end
-- the experiment") deletes every application for it. All that is kept is this anonymous record: counts only, no names,
-- addresses or reasons.
CREATE TABLE IF NOT EXISTS remote_experiment_records (
	id INTEGER PRIMARY KEY,
	experiment_id INTEGER NOT NULL,
	ended_at TEXT NOT NULL,
	-- 'admin' (the End experiment button) or 'automatic' (the day after the experiment's last day).
	ended_by TEXT NOT NULL,
	applications INTEGER NOT NULL,
	assigned INTEGER NOT NULL,
	rejected INTEGER NOT NULL,
	unconfirmed INTEGER NOT NULL
);

-- The names Martin chose (28 Nov): the Pi at remote.amybo.org, the group "AEP remote users". Only the row 0014 added,
-- and only while it still has 0014's values, so a later edit on the admin page is never undone.
UPDATE remote_experiments SET name = 'AEP remote users', hostname = 'remote.amybo.org'
	WHERE name = 'Glasgow 2026' AND hostname = 'remote-glasgow.amybo.org'
	AND NOT EXISTS (SELECT 1 FROM remote_experiments WHERE hostname = 'remote.amybo.org');
