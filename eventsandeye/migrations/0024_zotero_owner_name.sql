-- A no-key group's owner as Zotero names them (their name, else their user name), seen on the group's papers
-- (meta.createdByUser) and kept for the "Copied automatically from ..." line of the highlights note.
ALTER TABLE zotero_people ADD COLUMN owner_name TEXT;
