-- amybo.org (not Events&I): the DSP Lab, amybo.org/DSP/reports (src/dsp/lab.ts). Idempotent; adds one table and changes
-- nothing that exists.
--
-- dsp_lab_docs: one document per collection and author, as dsp_docs. reports: that person's saved reports
-- ({ name, key, title, report, updatedAt, by }; names are unique across people, checked when saved). media: their
-- photos and clips ({ id, runId, kind, file, thumbFile, atMs, shiftS, ... }); the bytes are in the bucket under
-- dsp/media/u-<person id>-<random>.<ext>. People are the ids of dsp_people; no email address is stored.
CREATE TABLE IF NOT EXISTS dsp_lab_docs (
	coll TEXT NOT NULL CHECK (coll IN ('reports', 'media')),
	author TEXT NOT NULL,
	data TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (coll, author)
);
