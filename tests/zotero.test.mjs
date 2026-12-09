// Zotero sync (amybo.org/zotero/sync): the real src/zotero/ code against an in-memory Zotero (tests/helpers/zotero-fake.mjs)
// loaded with a recorded fixture: five of Martin's "AMYBO closed" papers, their notes and attachments, and their AMYBO
// group copies, recorded read-only on 9 Dec 2026 and sanitised (tests/fixtures/zotero/libraries.json). His papers are
// linked the way his drag left them: owl:sameAs on the My Library side, pointing at the group copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { d1 } from './helpers/d1.mjs';
import { FakeZotero, Library } from './helpers/zotero-fake.mjs';

register('./helpers/ts-resolve.mjs', import.meta.url);
const core = await import('../src/zotero/core.ts');
const { runZoteroSync } = await import('../src/zotero/sync.ts');
const server = await import('../src/zotero/server.ts');

const FX = JSON.parse(readFileSync(new URL('./fixtures/zotero/libraries.json', import.meta.url), 'utf8'));
const MIGRATIONS = new URL('../eventsandeye/migrations/', import.meta.url);
const U = FX.userId, G = FX.groupId, CK = FX.collection.key;
const USER_KEY = 'Ruser0readonly0key000001', WRITE_KEY = 'Wuser0write0key000000001', GROUP_KEY = 'Ggroup0write0key00000001';
const SECRET = ['unit', 'test', 'only'].join('-').repeat(4);
const READ_ONLY = { user: { library: true, notes: true, files: false, write: false } };

function world() {
	const z = new FakeZotero({
		keys: {
			[USER_KEY]: { userID: U, username: 'example', displayName: 'Example Member', access: READ_ONLY },
			[WRITE_KEY]: { userID: U, username: 'example', displayName: 'Example Member', access: { user: { library: true, notes: true, files: true, write: true }, groups: { [G]: { library: true, write: true } } } },
			[GROUP_KEY]: { userID: 2, username: 'martin', access: { user: { library: true }, groups: { [G]: { library: true, write: true } } } },
		},
		user: new Library('user', U, FX.user, FX.userVersion),
		group: new Library('group', G, FX.group, FX.groupVersion),
		collections: [FX.collection],
	});
	const DB = d1();
	for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) DB.raw.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
	const env = { DB, DEV_MODE: 'true', TOKEN_SECRET: 'unit-'.repeat(8), NOTIFY_EMAIL: 'hello@amybo.org', SITE_URL: 'https://amybo.org', ZOTERO_GROUP_ID: String(G), ZOTERO_GROUP_KEY: GROUP_KEY, ZOTERO_KEY_SECRET: SECRET };
	return { z, DB, env };
}
async function signUp(w, key = USER_KEY) {
	const now = new Date().toISOString();
	w.DB.raw.prepare("INSERT INTO zotero_people (user_id, username, display_name, key_enc, key_hash, status, next_due, created_at, updated_at) VALUES (?, 'example', 'Example Member', ?, ?, 'active', 0, ?, ?)")
		.run(U, await core.encryptKey(SECRET, key), await core.keyHash(key), now, now);
}
const due = (w) => w.DB.raw.exec('UPDATE zotero_people SET next_due = 0');
const run = (w, o = {}) => runZoteroSync(w.env, { fetch: w.z.fetch, ...o });
const person = (w) => w.DB.raw.prepare('SELECT * FROM zotero_people WHERE user_id = ?').get(U);
const itemRow = (w, k) => w.DB.raw.prepare('SELECT * FROM zotero_items WHERE user_id = ? AND source_key = ?').get(U, k);
const outbox = (w) => w.DB.raw.prepare('SELECT to_addr, subject, text_body FROM dev_outbox ORDER BY id').all();
const groupTops = (w) => [...w.z.group.objects.values()].filter((o) => !o.data.parentItem);

/** A new paper in the person's AMYBO closed: details, a note, a stored PDF with two highlights. */
function addPaper(w, { title = 'Hydrogen-oxidising bacteria grown on electrolysis gas in a closed loop', doi = '10.9999/example.2026.001', key = 'NEWPAPR1' } = {}) {
	const lib = w.z.user;
	lib.put(key, { itemType: 'journalArticle', title, creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Example' }], abstractNote: 'An abstract.', publicationTitle: 'Journal of Examples', date: '2026', DOI: doi, url: 'https://example.org/paper', extra: '', tags: [{ tag: 'HOB' }], collections: [CK], relations: {}, dateAdded: '2026-12-09T10:00:00Z', dateModified: '2026-12-09T10:00:00Z' });
	lib.put('NEWNOTE1', { itemType: 'note', parentItem: key, note: '<p>My reading notes.</p>', tags: [], collections: [], relations: {} });
	lib.put('NEWPDF01', { itemType: 'attachment', parentItem: key, linkMode: 'imported_file', title: 'Full Text PDF', contentType: 'application/pdf', filename: 'paper.pdf', md5: 'abc', mtime: 1, tags: [], relations: {} });
	lib.put('NEWANN01', { itemType: 'annotation', parentItem: 'NEWPDF01', annotationType: 'highlight', annotationText: 'yield of 0.5 g/g H2', annotationComment: 'Compare with Solein <3', annotationPageLabel: '4', annotationSortIndex: '00003|000100|00200', tags: [] });
	lib.put('NEWANN02', { itemType: 'annotation', parentItem: 'NEWPDF01', annotationType: 'note', annotationComment: 'Check the medium recipe.', annotationPageLabel: '2', annotationSortIndex: '00001|000100|00200', tags: [{ tag: 'media' }] });
}

// ---------- the key ----------

test('key check: read-only with notes is accepted; write, missing notes or group write are refused', () => {
	assert.equal(core.checkAccess({ userID: 1, access: READ_ONLY }).ok, true);
	const w = core.checkAccess({ userID: 1, access: { user: { library: true, notes: true, write: true } } });
	assert.equal(w.ok, false);
	assert.match(w.problems.join(), /untick "Allow write access"/);
	assert.match(core.checkAccess({ userID: 1, access: { user: { library: true } } }).problems.join(), /Allow notes access/);
	assert.match(core.checkAccess({ userID: 1, access: { user: { library: true, notes: true }, groups: { all: { library: true, write: true } } } }).problems.join(), /all your groups/);
	const extra = core.checkAccess({ userID: 1, access: { user: { library: true, notes: true, files: true }, groups: { 5: { library: true, write: false } } } });
	assert.equal(extra.ok, true);
	assert.equal(extra.extras.length, 2, 'file and group read access are mentioned, not refused');
	assert.equal(core.isKeyShape('a'.repeat(24)), true);
	assert.equal(core.isKeyShape('a'.repeat(23)), false);
	assert.equal(core.isKeyShape('a'.repeat(23) + '-'), false);
});

test('keys are encrypted at rest and need the same secret back', async () => {
	const enc = await core.encryptKey(SECRET, USER_KEY);
	assert.ok(!enc.includes(USER_KEY));
	assert.equal(await core.decryptKey(SECRET, enc), USER_KEY);
	await assert.rejects(core.decryptKey('another-secret-'.repeat(3), enc));
	assert.notEqual(await core.encryptKey(SECRET, USER_KEY), enc, 'a fresh IV every time');
	await assert.rejects(core.encryptKey('short', USER_KEY), /ZOTERO_KEY_SECRET/);
});

// ---------- the mapping ----------

test('mapping a new paper: details and tags, Closed Access, a link back, no files, nothing from the person\'s library layout', () => {
	const src = FX.user.find((o) => o.key === '5CXC2H6W');
	const out = core.mapItem(src, { userId: U });
	assert.equal(out.title, src.data.title);
	assert.deepEqual(out.creators, src.data.creators);
	assert.equal(out.DOI, src.data.DOI);
	assert.ok(out.tags.some((t) => t.tag === 'Closed Access'));
	assert.deepEqual(out.collections, [], 'never the person\'s collection keys');
	assert.deepEqual(out.relations, { 'owl:sameAs': `http://zotero.org/users/${U}/items/5CXC2H6W` });
	assert.equal(out.dateAdded, src.data.dateAdded);
	for (const k of ['key', 'version', 'dateModified', 'parentItem']) assert.ok(!(k in out), `${k} not copied`);
	assert.ok(!JSON.stringify(out).includes('"attachment"'));
	assert.deepEqual(core.mapItem(src, { userId: U, newCollection: 'ABCD1234' }).collections, ['ABCD1234']);
});

test('mapping onto an existing copy keeps its collections, relations, Date Added and group-only tags', () => {
	const src = FX.user.find((o) => o.key === 'UYRZF86C');
	const grp = FX.group.find((o) => o.key === 'NSXFHT2X').data;
	const out = core.mapItem(src, { userId: U, existing: grp });
	assert.deepEqual(out.collections, grp.collections);
	assert.deepEqual(out.relations, grp.relations);
	assert.equal(out.dateAdded, grp.dateAdded);
	assert.deepEqual(out.tags.map((t) => t.tag).sort(), ['Closed Access', 'PHB'], 'PHB was added in the group: it stays');
	assert.equal(core.differs(out, grp), false, 'Martin\'s copy is already up to date');
});

test('tags: a tag the person removes goes from the group copy; tags added in the group stay', () => {
	const t = (...n) => n.map((tag) => ({ tag }));
	assert.deepEqual(core.mergeTags(t('A', 'B', 'G'), t('A'), ['A', 'B'], ['Closed Access']).map((x) => x.tag), ['A', 'G', 'Closed Access']);
	assert.deepEqual(core.mergeTags(t('A', 'B'), t('A'), null).map((x) => x.tag), ['A', 'B'], 'nothing removed without a record of what was pushed');
});

test('highlights and comments become one text note, in reading order, escaped; none gives no note', () => {
	const html = core.annotationsNote([
		{ key: 'A2', data: { itemType: 'annotation', annotationType: 'highlight', annotationText: 'second <b>', annotationComment: 'why', annotationPageLabel: '9', annotationSortIndex: '00002' } },
		{ key: 'A1', data: { itemType: 'annotation', annotationType: 'note', annotationComment: 'first', annotationPageLabel: '1', annotationSortIndex: '00001', tags: [{ tag: 'x' }] } },
		{ key: 'A3', data: { itemType: 'annotation', annotationType: 'image', annotationPageLabel: '3', annotationSortIndex: '00003' } },
	], 'Nelly');
	assert.ok(html.indexOf('first') < html.indexOf('second'));
	assert.match(html, /“second &lt;b&gt;” \(p\. 9\)/);
	assert.match(html, /\[Picture \(p\. 3\)\]/);
	assert.match(html, /Tags: x/);
	assert.match(html, /Nelly's Zotero/);
	assert.equal(core.annotationsNote([], 'Nelly'), null);
});

// ---------- duplicate detection ----------

function lookupFrom(objs) {
	const es = objs.map((o) => core.groupEntry(o));
	return { byKey: (k) => es.find((e) => e.key === k), bySameAs: (u) => es.filter((e) => e.sameAs.includes(u)), byDoi: (d) => es.filter((e) => e.doi === d && !e.parent), byTitle: (t) => es.filter((e) => e.titleKey === t && !e.parent) };
}

test('duplicates: the drag\'s owl:sameAs on the My Library side finds every recorded group copy', async () => {
	const look = lookupFrom(FX.group);
	for (const src of FX.user.filter((o) => !o.data.parentItem)) {
		const m = await core.findGroupCopy(src, U, G, look);
		assert.equal(m.kind, 'linked-from-source', src.key);
		assert.equal(`http://zotero.org/groups/${G}/items/${m.entry.key}`, src.data.relations['owl:sameAs']);
	}
});

test('duplicates: a link on the group side, the earlier mapping, a deleted copy, and unlinked DOI or title matches', async () => {
	const src = structuredClone(FX.user.find((o) => o.key === '5CXC2H6W'));
	src.data.relations = {};
	const grp = structuredClone(FX.group);
	const k8 = grp.find((o) => o.key === 'K8Z9GC3V');
	assert.equal((await core.findGroupCopy(src, U, G, lookupFrom(grp))).kind, 'same-doi', 'same DOI, no link: reported, not merged');
	k8.data.relations = { 'owl:sameAs': [`http://zotero.org/users/${U}/items/5CXC2H6W`, 'http://zotero.org/users/42/items/ZZZZZZZZ'] };
	assert.equal((await core.findGroupCopy(src, U, G, lookupFrom(grp))).kind, 'linked-from-group');
	assert.equal((await core.findGroupCopy(src, U, G, lookupFrom(grp), 'K8Z9GC3V')).kind, 'mapped');
	assert.equal((await core.findGroupCopy(src, U, G, lookupFrom(grp), 'GONE0000')).kind, 'group-deleted');
	k8.data.relations = {};
	k8.data.DOI = '';
	assert.equal((await core.findGroupCopy(src, U, G, lookupFrom(grp))).kind, 'same-title');
	k8.data.title = 'Something else entirely, at length';
	assert.equal((await core.findGroupCopy(src, U, G, lookupFrom(grp))).kind, 'none');
	k8.data.deleted = 1;
	assert.equal((await core.findGroupCopy(src, U, G, lookupFrom(grp), 'K8Z9GC3V')).kind, 'group-deleted', 'a copy in the group\'s bin counts as deleted');
});

test('DOIs compare without their resolver prefix or case', () => {
	assert.equal(core.normDoi('https://doi.org/10.1016/J.X.2020.1'), '10.1016/j.x.2020.1');
	assert.equal(core.normDoi('doi: 10.1/x'), null);
	assert.equal(core.normDoi('10.1234/abc'), '10.1234/abc');
});

// ---------- the scheduled sync ----------

test('first run on Martin\'s recorded papers: all five found linked and up to date, notes matched, nothing written', async () => {
	const w = world();
	await signUp(w);
	const r = await run(w);
	const p = r.people[0];
	assert.equal(p.unchanged.length, 5);
	assert.deepEqual([p.created.length, p.updated.length, p.skipped.length, p.notesCreated, p.notesUpdated], [0, 0, 0, 0, 0]);
	assert.equal(w.z.writes.length, 0);
	assert.equal(itemRow(w, 'UYRZF86C').group_key, 'NSXFHT2X');
	assert.equal(JSON.parse(itemRow(w, 'UYRZF86C').notes).AICXPFBX, 'TWAA7N3P', 'his child note is matched to its group copy');
	assert.equal(person(w).lib_version, FX.userVersion);
	assert.ok(!w.z.calls.some((c) => c.key === GROUP_KEY && c.path.startsWith('/users/')), 'the group key never reads a person\'s library');
	assert.ok(!w.z.calls.some((c) => c.key === USER_KEY && c.method !== 'GET'), 'the person\'s key only ever reads');

	// The next hour: nothing changed, so one request each side (both 304) and nothing more.
	w.z.calls.length = 0;
	due(w);
	const r2 = await run(w);
	assert.equal(r2.requests, 2);
	assert.equal(w.z.writes.length, 0);
	// Not due yet: no request at all.
	w.z.calls.length = 0;
	const r3 = await run(w);
	assert.equal(r3.ran, false);
	assert.equal(w.z.calls.length, 0);
});

test('a paper added to AMYBO closed is created once in the group: Closed Access, linked, its note, its highlights, never its PDF', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	addPaper(w);
	due(w);
	const r = await run(w);
	const p = r.people[0];
	assert.equal(p.created.length, 1);
	assert.equal(p.notesCreated, 1);
	assert.equal(p.highlightNotes, 1);
	const copy = groupTops(w).find((o) => o.data.title.startsWith('Hydrogen-oxidising'));
	assert.ok(copy.data.tags.some((t) => t.tag === 'Closed Access'));
	assert.ok(copy.data.tags.some((t) => t.tag === 'HOB'));
	assert.equal(copy.data.relations['owl:sameAs'], `http://zotero.org/users/${U}/items/NEWPAPR1`);
	const kids = w.z.group.children(copy.key);
	assert.equal(kids.length, 2);
	assert.ok(kids.every((k) => k.data.itemType === 'note'), 'no attachment in the group');
	const hl = kids.find((k) => k.data.note.includes('Highlights and comments'));
	assert.ok(hl.data.note.indexOf('Check the medium recipe') < hl.data.note.indexOf('yield of 0.5'), 'page 2 before page 4');
	assert.match(hl.data.note, /Compare with Solein &lt;3/);
	const note = kids.find((k) => k.data.note === '<p>My reading notes.</p>');
	assert.equal(note.data.relations['owl:sameAs'], `http://zotero.org/users/${U}/items/NEWNOTE1`);
	for (const wr of w.z.writes) {
		assert.ok(wr.headers['if-unmodified-since-version'], 'every write is conditional');
		if (wr.method === 'POST') assert.match(wr.headers['zotero-write-token'], /^[0-9a-f]{32}$/);
		assert.ok(!JSON.stringify(wr.body).match(/"itemType":"attachment"|paper\.pdf|"md5"/), 'nothing about the file is sent');
	}
	// Run again: nothing new, nothing written, no second copy.
	const before = w.z.writes.length;
	due(w);
	await run(w);
	assert.equal(w.z.writes.length, before);
	assert.equal(groupTops(w).filter((o) => o.data.title.startsWith('Hydrogen-oxidising')).length, 1);
});

test('edits follow: a changed title, a changed note, a new highlight, a removed tag', async () => {
	const w = world();
	await signUp(w);
	addPaper(w);
	await run(w);
	const copyKey = itemRow(w, 'NEWPAPR1').group_key;
	w.z.user.edit('NEWPAPR1', { title: 'Hydrogen-oxidising bacteria grown on electrolysis gas (revised)', tags: [] });
	w.z.user.edit('NEWNOTE1', { note: '<p>My reading notes, longer.</p>' });
	w.z.user.put('NEWANN03', { itemType: 'annotation', parentItem: 'NEWPDF01', annotationType: 'underline', annotationText: 'a third one', annotationPageLabel: '7', annotationSortIndex: '00007', tags: [] });
	w.z.writes.length = 0;
	due(w);
	const p = (await run(w)).people[0];
	assert.equal(p.updated.length, 1);
	assert.equal(p.notesUpdated, 1);
	assert.equal(p.highlightNotes, 1);
	assert.ok(w.z.writes.every((x) => x.method === 'PUT'), 'updates, not new items');
	const copy = w.z.group.objects.get(copyKey);
	assert.match(copy.data.title, /revised/);
	assert.deepEqual(copy.data.tags.map((t) => t.tag), ['Closed Access'], 'HOB was removed in My Library, so it goes; Closed Access stays');
	assert.ok(w.z.group.children(copyKey).some((k) => k.data.note.includes('a third one')));
	assert.equal(groupTops(w).filter((o) => o.data.title.includes('revised')).length, 1);
});

test('a manual drag later never duplicates: the copy this sync made carries the link Zotero desktop looks for', async () => {
	const w = world();
	await signUp(w);
	addPaper(w);
	await run(w);
	const copy = w.z.group.objects.get(itemRow(w, 'NEWPAPR1').group_key);
	// Zotero desktop: an item is linked to a group item when either carries owl:sameAs to the other.
	assert.deepEqual(core.relationList(copy.data.relations), [core.userItemUri(U, 'NEWPAPR1')]);
});

test('linked from the group side (a drag from the group into My Library): updated, not duplicated', async () => {
	const w = world();
	// Nelly has a copy she dragged from the group: the link is on the group item.
	w.z.user.put('NELLYCP1', { ...structuredClone(FX.group.find((o) => o.key === 'X7N8KFZP').data), collections: [CK], relations: {}, abstractNote: 'Her corrected abstract.' });
	w.z.group.edit('X7N8KFZP', { relations: { 'owl:sameAs': core.userItemUri(U, 'NELLYCP1') } });
	await signUp(w);
	const p = (await run(w)).people[0];
	assert.ok(p.updated.some((x) => x.key === 'NELLYCP1' && x.groupKey === 'X7N8KFZP' && x.how === 'linked-from-group'));
	assert.equal(p.created.length, 0);
	assert.equal(w.z.group.objects.get('X7N8KFZP').data.abstractNote, 'Her corrected abstract.');
});

test('the same paper already in the group without a link is left alone and recorded', async () => {
	const w = world();
	addPaper(w, { title: 'Microbes and the Next Nitrogen Revolution', doi: '10.1021/ACS.EST.7B00916', key: 'DUPDOI01' });
	await signUp(w);
	const p = (await run(w)).people[0];
	assert.equal(p.created.length, 0);
	assert.equal(p.skipped.length, 1);
	assert.match(p.skipped[0].reason, /already in the group as KU8AURTL \(same DOI\)/);
	assert.equal(itemRow(w, 'DUPDOI01').state, 'skipped');
	assert.equal(w.z.writes.length, 0);
	assert.ok(w.DB.raw.prepare("SELECT * FROM zotero_log WHERE kind = 'skipped'").all().length === 1);
});

test('taken out of the collection: the group copy stays, is no longer updated, and it is recorded', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	w.z.user.edit('2MC6VQPS', { collections: [], title: 'Edited after removal' });
	due(w);
	const p = (await run(w)).people[0];
	assert.deepEqual(p.removed.map((x) => x.key), ['2MC6VQPS']);
	assert.equal(itemRow(w, '2MC6VQPS').state, 'removed');
	assert.ok(w.z.group.objects.has('LTXN9XVZ'));
	assert.notEqual(w.z.group.objects.get('LTXN9XVZ').data.title, 'Edited after removal');
	assert.equal(w.z.writes.length, 0);
	// Put back: it syncs again (the edit now follows).
	w.z.user.edit('2MC6VQPS', { collections: [CK] });
	due(w);
	const p2 = (await run(w)).people[0];
	assert.ok(p2.updated.some((x) => x.key === '2MC6VQPS' && x.groupKey === 'LTXN9XVZ'));
});

test('a group copy deleted in the group is not made again', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	w.z.group.remove('LTXN9XVZ');
	w.z.user.edit('2MC6VQPS', { title: 'A change' });
	due(w);
	const p = (await run(w)).people[0];
	assert.equal(p.created.length, 0);
	assert.match(p.skipped[0].reason, /deleted in the group/);
	assert.equal(itemRow(w, '2MC6VQPS').state, 'group-deleted');
});

test('someone adds the same paper by hand while a run is under way: 412, re-read, linked instead of duplicated', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	addPaper(w);
	w.z.beforeWrite = () => {
		// Martin drags it in by hand in Zotero desktop, which links it from... the My Library side cannot be seen here; the
		// group copy he makes from the group side carries the link.
		w.z.group.put('HANDCOPY', { itemType: 'journalArticle', title: 'Hydrogen-oxidising bacteria grown on electrolysis gas in a closed loop', DOI: '10.9999/example.2026.001', tags: [], collections: [], relations: { 'owl:sameAs': core.userItemUri(U, 'NEWPAPR1') } });
	};
	due(w);
	const p = (await run(w)).people[0];
	assert.equal(p.created.length, 0);
	assert.ok(p.updated.some((x) => x.groupKey === 'HANDCOPY'));
	assert.equal(groupTops(w).filter((o) => o.data.title.startsWith('Hydrogen-oxidising')).length, 1);
});

test('a small request budget: the work carries over to the next run, with no duplicates', async () => {
	const w = world();
	await signUp(w);
	for (let i = 1; i <= 4; i++) addPaper(w, { key: `BUDGET0${i}`, title: `Budget paper number ${i} about hydrogen bacteria`, doi: `10.9999/budget.${i}` });
	const r1 = await run(w, { budget: 8 });
	assert.ok(r1.people[0].left > 0, 'not finished');
	assert.equal(person(w).next_due <= Date.now(), true, 'due again at once');
	for (let i = 0; i < 10 && person(w).pending; i++) await run(w, { budget: 8 });
	assert.equal(person(w).pending, null);
	for (let i = 1; i <= 4; i++) assert.equal(groupTops(w).filter((o) => o.data.title === `Budget paper number ${i} about hydrogen bacteria`).length, 1);
});

test('a deleted key (403) stops that person, drops their key and tells the admin', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	w.z.revoked.add(USER_KEY);
	w.z.user.edit('2MC6VQPS', { title: 'x' });
	due(w);
	const r = await run(w);
	assert.equal(r.people[0].status, 'revoked');
	const row = person(w);
	assert.equal(row.status, 'revoked');
	assert.equal(row.key_enc, null);
	assert.equal(row.key_hash, null);
	const mail = outbox(w);
	assert.equal(mail.length, 1);
	assert.equal(mail[0].to_addr, 'hello@amybo.org');
	assert.match(mail[0].subject, /Zotero sync stopped for Example Member/);
	due(w);
	w.z.calls.length = 0;
	const r2 = await run(w);
	assert.equal(r2.ran, false, 'a revoked person is never tried again');
});

test('Backoff and 429: no more requests until Zotero says so', async () => {
	const w = world();
	await signUp(w);
	w.z.backoffOnce = 120;
	await run(w);
	const until = Number(w.DB.raw.prepare("SELECT value FROM zotero_meta WHERE name = 'pause_until'").get().value);
	assert.ok(until > Date.now() + 100_000);
	due(w);
	w.z.calls.length = 0;
	const r = await run(w);
	assert.equal(r.ran, false);
	assert.equal(w.z.calls.length, 0);
	w.DB.raw.exec("DELETE FROM zotero_meta WHERE name = 'pause_until'");
	w.z.tooManyOnce = 30;
	await run(w);
	assert.ok(Number(w.DB.raw.prepare("SELECT value FROM zotero_meta WHERE name = 'pause_until'").get().value) > Date.now() + 20_000);
});

test('without the group key or the secret, the cron does nothing at all', async () => {
	const w = world();
	await signUp(w);
	delete w.env.ZOTERO_GROUP_KEY;
	const r = await run(w);
	assert.equal(r.ran, false);
	assert.equal(w.z.calls.length, 0);
});

test('a collection made after signing up is found; until then the person waits', async () => {
	const w = world();
	w.z.user.collections.clear();
	await signUp(w);
	await run(w);
	assert.equal(person(w).status, 'no-collection');
	w.z.user.collections.set(CK, FX.collection);
	due(w);
	const p = (await run(w)).people[0];
	assert.equal(person(w).status, 'active');
	assert.equal(p.unchanged.length, 5);
});

// ---------- the page's API ----------

async function call(w, fn, body) {
	const request = new Request('https://amybo.org/api/zotero/x', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.7' }, body: JSON.stringify(body) });
	const res = await server.handle(fn, { fetch: w.z.fetch })({ request, env: w.env });
	return { status: res.status, body: await res.json() };
}

test('page: check shows what the key can do and what would sync; a write key is refused with the fix', async () => {
	const w = world();
	const ok = await call(w, server.postCheck, { key: USER_KEY });
	assert.equal(ok.status, 200);
	assert.equal(ok.body.access.ok, true);
	assert.equal(ok.body.user.name, 'Example Member');
	assert.equal(ok.body.collection.total, 5);
	assert.ok(ok.body.collection.papers.every((p) => p.status === 'already in the group: kept up to date'));
	const bad = await call(w, server.postCheck, { key: WRITE_KEY });
	assert.equal(bad.body.access.ok, false);
	assert.match(bad.body.access.problems.join(' '), /Allow write access/);
	assert.equal(bad.body.collection, null, 'nothing more is read with a key that is not read-only');
	const junk = await call(w, server.postCheck, { key: 'not a key' });
	assert.equal(junk.status, 400);
	const unknown = await call(w, server.postCheck, { key: 'X'.repeat(24) });
	assert.match(unknown.body.error, /does not recognise this key/);
});

test('page: no collection yet says so', async () => {
	const w = world();
	w.z.user.collections.clear();
	const r = await call(w, server.postCheck, { key: USER_KEY });
	assert.equal(r.body.access.ok, true);
	assert.equal(r.body.collection, null);
});

test('page: start stores the key encrypted, stop deletes it, status reports', async () => {
	const w = world();
	assert.equal((await call(w, server.postStart, { key: WRITE_KEY })).status, 400, 'a write key cannot start');
	const s = await call(w, server.postStart, { key: USER_KEY });
	assert.equal(s.status, 200);
	assert.match(s.body.token, /^[A-Za-z0-9_-]{20,}$/);
	const row = person(w);
	assert.equal(row.status, 'active');
	assert.ok(!JSON.stringify(row).includes(USER_KEY), 'the key is not stored in clear');
	assert.equal(await core.decryptKey(SECRET, row.key_enc), USER_KEY);
	assert.equal((await call(w, server.postStatus, { token: s.body.token })).body.status, 'active');
	// The cron picks it up straight away.
	assert.equal((await run(w)).people.length, 1);
	const st = await call(w, server.postStatus, { token: s.body.token });
	assert.equal(st.body.counts.synced, 5);
	// Stop with the key (any browser) or the token (this browser).
	const stop = await call(w, server.postStop, { key: USER_KEY });
	assert.equal(stop.body.stopped, true);
	const after = person(w);
	assert.equal(after.status, 'stopped');
	assert.equal(after.key_enc, null);
	assert.equal(after.key_hash, null);
	assert.equal((await call(w, server.postStop, { token: s.body.token })).body.already, true);
	due(w);
	assert.equal((await run(w)).ran, false, 'nothing syncs after Stop');
	// Starting again later keeps the links made before (no duplicates).
	await call(w, server.postStart, { key: USER_KEY });
	const again = (await run(w)).people[0];
	assert.equal(again.created.length, 0);
});

test('page: without ZOTERO_KEY_SECRET, start refuses rather than storing a key in clear', async () => {
	const w = world();
	delete w.env.ZOTERO_KEY_SECRET;
	const r = await call(w, server.postStart, { key: USER_KEY });
	assert.equal(r.status, 503);
	assert.equal(person(w), undefined);
});

test('page: key checks are limited per address', async () => {
	const w = world();
	let last;
	for (let i = 0; i <= server.MAX_CHECKS_PER_HOUR; i++) last = await call(w, server.postCheck, { key: 'X'.repeat(24) });
	assert.equal(last.status, 429);
});
