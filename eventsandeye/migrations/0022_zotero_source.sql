-- amybo.org (not Events&I): two ways to sign up for the Zotero sync (src/zotero/core.ts classifyKey). The organiser's
-- decision, 10 Dec 2026: "Let them use whichever they prefer." Either AMYBO closed in the personal library (a key that
-- can, in principle, read the whole personal library), or a private group of their own (a key that reads only that
-- group): then the whole group is the source, its folders playing the part of AMYBO closed's sub-folders.
--
-- source: "users/<id>" or "groups/<id>". NULL (every row before this migration) means "users/<user_id>". One sign-up per
-- Zotero user (user_id stays the key): signing up again with the other kind of key replaces the first.
ALTER TABLE zotero_people ADD COLUMN source TEXT;
