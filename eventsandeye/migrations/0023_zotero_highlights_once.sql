-- amybo.org (not Events&I): the highlights note on a paper in the AMYBO group is kept short (src/zotero/core.ts
-- annotationsNote).
--
-- capped: 1 once a paper's highlights note was shortened and the admin told, so the email goes once a paper, not at
-- every later change. NULL (every row before this migration) means not yet told.
ALTER TABLE zotero_items ADD COLUMN capped INTEGER;

-- One-off: every paper that already has a highlights note is checked again at the next run (its source key goes into
-- its person's pending list, which the run works through before looking for anything new), so notes written before
-- this change are brought up to date. Papers taken out of the folder or given up on are not touched.
UPDATE zotero_people SET
	pending = (
		SELECT json_group_array(k) FROM (
			SELECT source_key AS k FROM zotero_items WHERE user_id = zotero_people.user_id AND annot_note IS NOT NULL AND state = 'synced'
			UNION
			SELECT value FROM json_each(COALESCE(zotero_people.pending, '[]'))
		)
	),
	next_due = 0
WHERE EXISTS (SELECT 1 FROM zotero_items i WHERE i.user_id = zotero_people.user_id AND i.annot_note IS NOT NULL AND i.state = 'synced');
