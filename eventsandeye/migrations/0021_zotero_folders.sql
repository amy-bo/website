-- amybo.org (not Events&I): sub-folders for the Zotero sync (src/zotero/folders.ts). Martin, 10 Dec 2026: papers in
-- sub-folders of AMYBO closed are read too, and their group copies filed in the matching AMYBO group folder; with no
-- match, in one "Incoming closed access" folder, reported to the admin.
--
-- folders: JSON array of the person's collection keys (AMYBO closed and its sub-folders) the paper was in when last
-- synced, so a move is seen (and the newly matching group folder added; none is ever removed).
-- unmatched: JSON array of the paper's folder paths under AMYBO closed with no full match in the group
-- ("Fermentation › Yeast"), or NULL: what the admin is told about, and the person's status page shows.
ALTER TABLE zotero_items ADD COLUMN folders TEXT;
ALTER TABLE zotero_items ADD COLUMN unmatched TEXT;

-- zotero_people (findings from review, 10 Dec 2026):
-- subtree: JSON array of the person's folder keys under AMYBO closed at the last check (a folder new there is listed).
-- scan: a first full look at the folders, saved as it goes ({ target, done, members }), so it can span runs.
-- failures: JSON { "<paper key>": tries }: a paper failing 5 checks in a row is given up on (state 'failed', admin told).
ALTER TABLE zotero_people ADD COLUMN subtree TEXT;
ALTER TABLE zotero_people ADD COLUMN scan TEXT;
ALTER TABLE zotero_people ADD COLUMN failures TEXT;
