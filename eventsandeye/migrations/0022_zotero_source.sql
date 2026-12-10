-- amybo.org (not Events&I): two ways to sign up for the Zotero sync (src/zotero/core.ts classifyKey). The organiser's
-- decision, 10 Dec 2026: "Let them use whichever they prefer." Either AMYBO closed in the personal library (a key that
-- can, in principle, read the whole personal library), or a private group of their own (a key that reads only that
-- group): then the whole group is the source, its folders playing the part of AMYBO closed's sub-folders.
--
-- source: "users/<id>" or "groups/<id>". NULL (every row before this migration) means "users/<user_id>". One sign-up per
-- Zotero user (user_id stays the key): signing up again with the other kind of key replaces the first.
ALTER TABLE zotero_people ADD COLUMN source TEXT;

-- The no-key way (10 Dec 2026, recommended): the person makes a private group, adds the AMYBO Zotero account to it and
-- sets File Editing to "No one". The cron lists the account's groups at most hourly (src/zotero/sync.ts discover) and
-- syncs each one that passes groupGate, with the AMYBO account's own key. Its row: user_id = -<group id> (so it never
-- clashes with a keyed sign-up of the owner's), via = 'amybo', owner_id = the group's owner, key_enc NULL.
-- Only when the key's account is the one named in ZOTERO_AMYBO_ACCOUNT (empty: no-key way off).
-- status also: 'refused' (the group allows files, is public or has other members in it), 'left' (the account was taken
-- out, or the group deleted), 'covered' (the owner shares the same group with a key of their own instead), 'stopped'
-- (the owner's keyed sign-up for the same group was stopped or its key revoked) and 'blocked' (set by the admin by hand).
-- The hourly look never restarts 'stopped', 'blocked' or 'covered': a stopped group starts again only if the account
-- is taken out and added back, or the owner signs up again; a blocked one only if the admin changes it.
ALTER TABLE zotero_people ADD COLUMN via TEXT;
ALTER TABLE zotero_people ADD COLUMN owner_id INTEGER;
