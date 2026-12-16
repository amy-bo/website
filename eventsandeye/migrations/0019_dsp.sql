-- amybo.org (not Events&I): the DSP (data sharing platform) story pages, amybo.org/DSP/<EXPERIMENT>/<Name> (src/dsp/).
-- Numbered 0019 so that the view-only change (0018, not merged yet) keeps its number. Idempotent.
--
-- dsp_people: one row per person who has opened a DSP page while signed in (Cloudflare Access). No email address is
-- stored: email_key is the SHA-256 of the lower-case address, as the Pis use. id is what pages see (random, not derived
-- from the address). public_name is the name chosen on the DSP page by people who are not on a Remote class list
-- (students keep the public name they chose when they signed up to Remote, from remote_applications).
CREATE TABLE IF NOT EXISTS dsp_people (
	id TEXT PRIMARY KEY,
	email_key TEXT NOT NULL UNIQUE,
	public_name TEXT,
	name_key TEXT UNIQUE,
	created_at TEXT NOT NULL
);

-- dsp_experiments: the experiments the DSP shows. remote_experiment_id links an experiment to the Remote course whose
-- class-code sign-ups are its owners (for GLAS26DEC: the Glasgow students). admin_id is the person whose story plays when
-- a link names no one, and who may close its votes (the admins in ADMIN_EMAILS always may).
CREATE TABLE IF NOT EXISTS dsp_experiments (
	slug TEXT PRIMARY KEY,
	label TEXT NOT NULL,
	remote_experiment_id INTEGER,
	admin_id TEXT,
	created_at TEXT NOT NULL
);

-- dsp_docs: saved views, notes, stories and write-ups (a write-up: an ordered set of sections, each a hypothesis, test,
-- result and conclusion with a figure, plus detail pages; its text is not seeded here but loaded at deploy time), one document per collection and author holding that author's items, exactly as
-- the claude.ai version of the page stored them (so the page's code is unchanged). Authors write only their own.
CREATE TABLE IF NOT EXISTS dsp_docs (
	coll TEXT NOT NULL CHECK (coll IN ('views', 'notes', 'stories', 'writeups')),
	author TEXT NOT NULL,
	data TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (coll, author)
);

-- dsp_polls: the question at the end of a story. options: JSON list of {key, label}. forum_topic_id: the
-- forum.amybo.org thread shown above the vote (NULL: none linked yet). status: open or closed (closed by the admin).
-- kind: pick (one answer each) or rank (each voter puts the options in order; results are Borda points). A story
-- owner has at most one of each kind per experiment.
CREATE TABLE IF NOT EXISTS dsp_polls (
	id TEXT PRIMARY KEY,
	exp TEXT NOT NULL,
	owner_id TEXT NOT NULL,
	question TEXT NOT NULL,
	hypothesis TEXT NOT NULL,
	options TEXT NOT NULL,
	forum_topic_id INTEGER,
	status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
	created_at TEXT NOT NULL,
	closed_at TEXT,
	kind TEXT NOT NULL DEFAULT 'pick' CHECK (kind IN ('pick', 'rank')),
	UNIQUE (exp, owner_id, kind)
);

-- dsp_suggestions: "Other" answers. A short title (60 characters at most) and optional text; others can vote for them.
CREATE TABLE IF NOT EXISTS dsp_suggestions (
	id TEXT PRIMARY KEY,
	poll_id TEXT NOT NULL,
	author_id TEXT NOT NULL,
	title TEXT NOT NULL,
	title_key TEXT NOT NULL,
	body TEXT,
	created_at TEXT NOT NULL,
	UNIQUE (poll_id, title_key)
);

-- dsp_votes: one vote per person per poll, changeable. choice: 'o:<option key>' or 's:<suggestion id>'; for a rank
-- poll, the voter's order of those, best first, comma-separated. role: owner or
-- viewer, decided when the vote was cast or last changed (so results survive the course's sign-ups being deleted).
CREATE TABLE IF NOT EXISTS dsp_votes (
	poll_id TEXT NOT NULL,
	person_id TEXT NOT NULL,
	choice TEXT NOT NULL,
	role TEXT NOT NULL CHECK (role IN ('owner', 'viewer')),
	updated_at TEXT NOT NULL,
	PRIMARY KEY (poll_id, person_id)
);

-- dsp_versions: earlier copies, so an edit can be undone. kind 'writeups' (ref: the author's id; data: their whole
-- write-ups document) or 'poll' (ref: the poll id; data: question, text and options). The last 100 per kind and ref.
CREATE TABLE IF NOT EXISTS dsp_versions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	kind TEXT NOT NULL CHECK (kind IN ('writeups', 'poll')),
	ref TEXT NOT NULL,
	data TEXT NOT NULL,
	saved_at TEXT NOT NULL,
	saved_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dsp_versions_ref ON dsp_versions (kind, ref, id);

-- Martin, as hello@amybo.org (ADMIN_EMAILS), with the public name Martin.
INSERT INTO dsp_people (id, email_key, public_name, name_key, created_at)
	VALUES ('umartin', '65ce968d6bed78dc6954bd217c8790d35b23d9a358ea7a47c370f727e9e72bd5', 'Martin', 'martin', '2026-12-08T12:00:00Z')
	ON CONFLICT DO NOTHING;

-- GLAS26DEC, owned by the Glasgow course on remote.amybo.org.
INSERT INTO dsp_experiments (slug, label, remote_experiment_id, admin_id, created_at)
	SELECT 'glas26dec', 'GLAS26DEC', (SELECT id FROM remote_experiments WHERE hostname = 'remote.amybo.org'), 'umartin', '2026-12-08T12:00:00Z'
	WHERE NOT EXISTS (SELECT 1 FROM dsp_experiments WHERE slug = 'glas26dec');

-- Martin's draft story "Electrolysis bubbles in the OD beam" and its three views, ported from the claude.ai DSP (8 Dec).
INSERT INTO dsp_docs (coll, author, data, updated_at) VALUES ('views', 'umartin', '{"items":[{"created":"2026-12-08T07:56:00.000Z","id":"vmc1whole","name":"GLAS26DEC: the whole run, power phases and the gap","state":{"bands":{"el-2.5":{"col":"#2f6fd6","on":true},"el-gap":{"col":"#e04848","on":true}},"ch":{"135":true,"45":true,"90":true},"cmp":{"m":"45","on":false,"with":[]},"cyc":{"on":false,"p":20,"raw":true},"exp":"glas26dec","gr":false,"lines":{"critical":true,"fault":true,"job":false,"lab":false,"notes":true,"presence":false,"system":false},"mode":"time","set":{"on":false,"s":60},"spg":{"m":0,"on":false},"temp":false,"v":3,"win":null,"x":"h","x0":null,"x1":null,"y":"raw"},"updated":"2026-12-08T07:56:00.000Z"},{"created":"2026-12-08T07:56:00.000Z","id":"vmc2window","name":"One OFF window at 5 %, 8 Dec 05:51 UTC","state":{"bands":{},"ch":{"135":true,"45":true,"90":true},"cmp":{"m":"45","on":false,"with":[]},"cyc":{"on":false,"p":20,"raw":true},"exp":"glas26dec","gr":false,"lines":{"critical":true,"fault":true,"job":false,"lab":false,"notes":true,"presence":false,"system":false},"mode":"win","set":{"on":false,"s":60},"spg":{"m":0,"on":false},"temp":false,"v":3,"win":318019.98,"x":"h","x0":null,"x1":null,"y":"raw"},"updated":"2026-12-08T07:56:00.000Z"},{"created":"2026-12-08T07:56:00.000Z","id":"vmc4since","name":"Since the 60 s pause began, 7 Dec 14:30 UTC","state":{"bands":{"odpause-60":{"col":"#9d8ae6","on":true},"presence":{"col":"#9aa3b2","on":true}},"ch":{"135":true,"45":true,"90":true},"cmp":{"m":"45","on":false,"with":[]},"cyc":{"on":false,"p":20,"raw":true},"exp":"glas26dec","gr":false,"lines":{"critical":true,"fault":true,"job":false,"lab":false,"notes":true,"presence":true,"system":false},"mode":"time","set":{"on":false,"s":60},"spg":{"m":0,"on":false},"temp":false,"v":3,"win":null,"x":"h","x0":72.5,"x1":null,"y":"raw"},"updated":"2026-12-08T07:56:00.000Z"}]}', '2026-12-08T07:56:00Z') ON CONFLICT DO NOTHING;

INSERT INTO dsp_docs (coll, author, data, updated_at) VALUES ('stories', 'umartin', '{"items":[{"created":"2026-12-08T07:56:00.000Z","draft":true,"exp":"glas26dec","id":"smc1spikes","steps":[{"id":"p1","text":"This is the whole of GLAS26DEC so far. Blue is the first eight hours at 2.5 % electrolysis power, when I doubt we made any bubbles, and the OD spikes are rare. Red is the six hours on 5 December when electrolysis did not run at all, and the spikes almost vanish there too, so they come with the bubbles.","viewId":"vmc1whole"},{"id":"p2","text":"Here is one gap between electrolysis pulses at 5 %, from 05:51 UTC on 8 December, with every 5 s reading. The grey is the 60 s when OD is paused after electrolysis switches off. 135° and 90° jump by a quarter or more within the window, while 45° moves by under 4 %.","viewId":"vmc2window"},{"id":"p3","image":"img/od-geometry.png","imageAlt":"Cutaway of the MN01 vial: electrode tips above the optical window, with the 45°, 90° and 135° detectors and the IR LED marked.","link":"https://claude.ai/artifact/RFRTrSx61Usc8y4EKWJ5Pg","linkText":"Open the optics model and look round it","text":"Our optics model says the 135° detector, looking forward along the beam, should see bubbles most strongly, and the 45° detector, looking back, least. That is what we see once the labels are put right: MN01''s Pioreactor config has 45° and 135° the wrong way round, so the spiky series logged as 45° is really 135°. So the mystery of the quiet 135° is solved: it was the 45° all along.","viewId":"vmc2window"},{"id":"p4","text":"The model also puts all three detectors'' views below the electrode tips, out of the path of a rising plume, so something must carry the bubbles down. My hypothesis is that the electrolysis bubbles are being entrained by the stirrer. To test it, we would pause stirring from electrolysis OFF until part-way through the OD window, then compare spike rates per channel with stirred windows. That needs Glasgow''s agreement first, and the results would appear here live.","viewId":"vmc4since"}],"title":"Electrolysis bubbles in the OD beam","updated":"2026-12-08T07:56:00.000Z"}]}', '2026-12-08T07:56:00Z') ON CONFLICT DO NOTHING;

-- The vote at the end of that story (options drafted from step 4; Martin can change them before sharing the link).
INSERT INTO dsp_polls (id, exp, owner_id, question, hypothesis, options, created_at)
	VALUES ('pglas26dec-martin', 'glas26dec', 'umartin', 'Should we test this hypothesis, and if so how?',
	'The electrolysis bubbles are being entrained by the stirrer. To test it, we would pause stirring from electrolysis OFF until part-way through the OD window, then compare spike rates per channel with stirred windows. That needs Glasgow''s agreement first, and the results would appear here live.',
	'[{"key":"pause","label":"Yes, as proposed: pause stirring around the OD readings"},{"key":"other-test","label":"Yes, but with a different test (say which under Other)"},{"key":"not-yet","label":"Not yet: let this run continue unchanged first"},{"key":"no","label":"No: I do not think this is worth testing"}]',
	'2026-12-08T12:00:00Z')
	ON CONFLICT DO NOTHING;
