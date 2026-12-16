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
const { runZoteroSync, schedule, isActive, isDormant, intervalMs, groupGate, fixNoteHtml } = await import('../src/zotero/sync.ts');
const server = await import('../src/zotero/server.ts');
const wl = await import('../src/zotero/wake-link.ts');
const F = await import('../src/zotero/folders.ts');

const FX = JSON.parse(readFileSync(new URL('./fixtures/zotero/libraries.json', import.meta.url), 'utf8'));
const MIGRATIONS = new URL('../eventsandeye/migrations/', import.meta.url);
const U = FX.userId, G = FX.groupId, CK = FX.collection.key;
const USER_KEY = 'Ruser0readonly0key000001', WRITE_KEY = 'Wuser0write0key000000001', GROUP_KEY = 'Ggroup0write0key00000001';
const SECRET = ['unit', 'test', 'only'].join('-').repeat(4);
const READ_ONLY = { user: { library: true, notes: true, files: false, write: false } };

// The AMYBO Zotero group: public, with the people who may share papers in it (members only).
const AMYBO_GROUP = (extra = []) => ({ name: 'AMYBO', type: 'PublicOpen', libraryReading: 'all', owner: 1, admins: [], members: [U, 8000001, ...extra] });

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
	z.group.meta = AMYBO_GROUP();
	const DB = d1();
	for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) DB.raw.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
	const env = { DB, DEV_MODE: 'true', TOKEN_SECRET: 'unit-'.repeat(8), NOTIFY_EMAIL: 'hello@amybo.org', SITE_URL: 'https://amybo.org', ZOTERO_GROUP_ID: String(G), ZOTERO_GROUP_KEY: GROUP_KEY, ZOTERO_KEY_SECRET: SECRET, ZOTERO_DISCOVER: 'false' };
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
	], 'Alex');
	assert.ok(html.indexOf('first') < html.indexOf('second'));
	assert.match(html, /“second &lt;b&gt;” \(p\. 9\)/);
	assert.match(html, /\[Picture \(p\. 3\)\]/);
	assert.match(html, /Tags: x/);
	assert.match(html, /Alex's Zotero/);
	assert.equal(core.annotationsNote([], 'Alex'), null);
});

test('highlighted text is capped per highlight and per paper; comments and pages kept; capped is reported', () => {
	const long = Array.from({ length: 80 }, (_, i) => `w${i}`).join(' ');
	const hl = (k, i) => ({ key: k, data: { itemType: 'annotation', annotationType: 'highlight', annotationText: long, annotationComment: `c${i}`, annotationPageLabel: String(i), annotationSortIndex: String(i).padStart(5, '0') } });
	const out = { capped: false };
	const html = core.annotationsNote(Array.from({ length: 8 }, (_, i) => hl(`K${i}`, i)), 'Alex', out);
	assert.equal(out.capped, true);
	const quoted = [...html.matchAll(/“([^”]*)”/g)].map((m) => m[1].replace(' …', '').split(' ').length);
	assert.ok(quoted.every((n) => n <= core.QUOTE_WORDS_EACH));
	assert.equal(quoted.reduce((a, b) => a + b, 0), core.QUOTE_WORDS_PAPER);
	assert.match(html, /\[Highlight \(p\. 7\)\]/);
	assert.match(html, /<p>c7<\/p>/);
	assert.doesNotMatch(html, /copyright/i);
	const small = { capped: true };
	core.annotationsNote([{ key: 'S', data: { itemType: 'annotation', annotationType: 'highlight', annotationText: 'short quote', annotationSortIndex: '1' } }], 'Alex', small);
	assert.equal(small.capped, false);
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
	// A member has a copy they dragged from the group: the link is on the group item.
	w.z.user.put('MEMBCP01', { ...structuredClone(FX.group.find((o) => o.key === 'X7N8KFZP').data), collections: [CK], relations: {}, abstractNote: 'Her corrected abstract.' });
	w.z.group.edit('X7N8KFZP', { relations: { 'owl:sameAs': core.userItemUri(U, 'MEMBCP01') } });
	await signUp(w);
	const p = (await run(w)).people[0];
	assert.ok(p.updated.some((x) => x.key === 'MEMBCP01' && x.groupKey === 'X7N8KFZP' && x.how === 'linked-from-group'));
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

async function call(w, fn, body, o = {}) {
	const request = new Request('https://amybo.org/api/zotero/x', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': o.ip ?? '192.0.2.7' }, body: JSON.stringify(body) });
	const res = await server.handle(fn, { fetch: w.z.fetch, now: o.now })({ request, env: w.env });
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

// ---------- adaptive polling (Martin, 10 Dec 2026) ----------

const MIN = 60_000, HOUR = 60 * MIN;

test('schedule: every 5 minutes until an hour passes with no change, then hourly; idle at exactly the hour', () => {
	const s = schedule({});
	assert.deepEqual(s, { activeMs: 5 * MIN, idleMs: 60 * MIN, windowMs: 60 * MIN, dormantMs: 360 * MIN, dormantAfterMs: 7 * 24 * HOUR, fixedMs: null });
	const now = Date.parse('2026-12-10T12:00:00Z');
	assert.equal(intervalMs(s, now, now), 5 * MIN, 'changed just now: active');
	assert.equal(intervalMs(s, now - HOUR + 1, now), 5 * MIN, 'one millisecond inside the hour: active');
	assert.equal(isActive(s, now - HOUR, now), false, 'exactly an hour: idle');
	assert.equal(intervalMs(s, now - HOUR, now), 60 * MIN);
	assert.equal(intervalMs(s, now - 24 * HOUR, now), 60 * MIN, 'a day ago: idle');
	assert.equal(intervalMs(s, null, now), 60 * MIN, 'never changed: idle');
	assert.equal(intervalMs(s, 0, now), 60 * MIN);
	// Configurable, and bad values fall back to the defaults.
	const c = schedule({ ZOTERO_ACTIVE_MINUTES: '2', ZOTERO_IDLE_MINUTES: '30', ZOTERO_ACTIVE_WINDOW_MINUTES: '20' });
	assert.equal(intervalMs(c, now - 20 * MIN + 1, now), 2 * MIN);
	assert.equal(intervalMs(c, now - 20 * MIN, now), 30 * MIN);
	assert.deepEqual(schedule({ ZOTERO_ACTIVE_MINUTES: 'x', ZOTERO_IDLE_MINUTES: '0', ZOTERO_ACTIVE_WINDOW_MINUTES: '-1' }), s);
	// ZOTERO_SYNC_MINUTES: one interval for everyone (with push on, the daily backup).
	const f = schedule({ ZOTERO_SYNC_MINUTES: '1440' });
	assert.equal(intervalMs(f, now, now), 1440 * MIN);
	assert.equal(intervalMs(f, null, now), 1440 * MIN);
});

test('schedule in a run: a change makes the person active for an hour, each change extends it, then hourly', async () => {
	const w = world();
	await signUp(w);
	const t0 = Date.parse('2026-12-10T09:00:00Z');
	const at = (t) => run(w, { now: () => t });
	await at(t0); // the first sync: Zotero answers 200
	assert.equal(person(w).last_change_at, t0, 'a 200 records the change');
	assert.equal(person(w).next_due, t0 + 5 * MIN);
	assert.equal((await at(t0 + 5 * MIN - 1)).why, 'nobody due');
	await at(t0 + 5 * MIN); // 304
	assert.equal(person(w).last_change_at, t0, 'a 304 is not a change');
	assert.equal(person(w).next_due, t0 + 10 * MIN, 'still active: 5 minutes');
	// Another change at 40 minutes: the hour starts again from there.
	addPaper(w);
	due(w);
	const t1 = t0 + 40 * MIN;
	assert.equal((await at(t1)).people[0].created.length, 1);
	assert.equal(person(w).last_change_at, t1, 'each change extends the hour');
	due(w);
	await at(t0 + 70 * MIN); // past t0's hour, inside t1's
	assert.equal(person(w).next_due, t0 + 75 * MIN, 'still active thanks to the second change');
	due(w);
	await at(t1 + HOUR - 1);
	assert.equal(person(w).next_due, t1 + HOUR - 1 + 5 * MIN, 'just inside the hour: 5 minutes');
	due(w);
	await at(t1 + HOUR);
	assert.equal(person(w).next_due, t1 + HOUR + 60 * MIN, 'an hour with no change: hourly');
});

test('a 304 reads no item rows from D1; a 200 does', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	const sql = [];
	const prepare = w.DB.prepare;
	w.DB.prepare = (q) => (sql.push(q), prepare(q));
	due(w);
	const r = await run(w);
	assert.equal(r.people.length, 1);
	assert.equal(r.people[0].unchanged.length + r.people[0].created.length + r.people[0].updated.length, 0);
	assert.deepEqual(sql.filter((q) => /zotero_items/.test(q)), [], 'no zotero_items query on a 304');
	assert.equal(sql.filter((q) => /FROM zotero_people/.test(q)).length, 1, 'just the schedule query');
	// A change: now the mapped rows are needed, and read.
	addPaper(w);
	sql.length = 0;
	due(w);
	await run(w);
	assert.ok(sql.some((q) => /FROM zotero_items WHERE user_id/.test(q)), 'a 200 reads the rows');
});

test('the per-run caps: 20 people and the request budget, people with recent changes first', async () => {
	const w = world();
	await signUp(w);
	await run(w); // fills the group index, so later runs cost one group request (304)
	const now = Date.now();
	const enc = await core.encryptKey(SECRET, 'Rother0readonly0key00001');
	const ins = w.DB.raw.prepare("INSERT INTO zotero_people (user_id, username, display_name, key_enc, collection_key, status, lib_version, next_due, last_change_at, created_at, updated_at) VALUES (?, 'p', 'P', ?, 'COLL0001', 'active', 5, ?, ?, 'x', 'x')");
	// 20 idle people, long overdue; 5 active people, only just due.
	for (let i = 0; i < 20; i++) ins.run(1000 + i, enc, i, now - 3 * HOUR);
	for (let i = 0; i < 5; i++) ins.run(2000 + i, enc, now - 5 + i, now - 10 * MIN);
	const asked = [];
	const fetch = async (url, init) => {
		const m = /\/users\/(\d+)\//.exec(url);
		if (m && Number(m[1]) !== U) { asked.push(Number(m[1])); return new Response(null, { status: 304, headers: { 'Last-Modified-Version': '5' } }); }
		return w.z.fetch(url, init);
	};
	const r = await runZoteroSync(w.env, { fetch });
	assert.equal(r.people.length, 20, 'at most 20 people a run');
	assert.deepEqual(r.people.slice(0, 5).map((p) => p.userId), [2000, 2001, 2002, 2003, 2004], 'active people first');
	assert.deepEqual(r.people.slice(5).map((p) => p.userId), Array.from({ length: 15 }, (_, i) => 1000 + i), 'then the longest overdue');
	// When the request budget bites first, it is still the active people who are checked.
	w.DB.raw.exec('UPDATE zotero_people SET next_due = 0 WHERE user_id >= 1000 AND user_id < 2000');
	w.DB.raw.exec('UPDATE zotero_people SET next_due = 1 WHERE user_id >= 2000');
	asked.length = 0;
	const small = await runZoteroSync(w.env, { fetch, budget: 4 }); // one group request, then three people
	assert.equal(small.requests, 4);
	assert.deepEqual(asked, [2000, 2001, 2002]);
});

// ---------- the slow tier: dormant after a quiet week ----------

const DAY = 24 * HOUR;

test('schedule: no activity for 7 days: every 6 hours; just under 7 days: hourly; activity: straight back to 5 minutes', () => {
	const s = schedule({});
	const now = Date.parse('2026-12-10T12:00:00Z');
	assert.equal(intervalMs(s, now - 7 * DAY + 1, now), 60 * MIN, 'one millisecond short of a week: hourly');
	assert.equal(isDormant(s, now - 7 * DAY, now), true, 'exactly 7 days: dormant');
	assert.equal(intervalMs(s, now - 7 * DAY, now), 360 * MIN);
	assert.equal(intervalMs(s, now - 90 * DAY, now), 360 * MIN);
	assert.equal(intervalMs(s, null, now), 60 * MIN, 'no activity known at all: not dormant');
	assert.equal(intervalMs(s, now, now), 5 * MIN, 'activity now: 5 minutes, whatever came before');
	const c = schedule({ ZOTERO_DORMANT_MINUTES: '720', ZOTERO_DORMANT_AFTER_DAYS: '3' });
	assert.equal(intervalMs(c, now - 3 * DAY + 1, now), 60 * MIN);
	assert.equal(intervalMs(c, now - 3 * DAY, now), 720 * MIN);
	assert.equal(intervalMs(schedule({ ZOTERO_SYNC_MINUTES: '1440' }), now - 30 * DAY, now), 1440 * MIN, 'a fixed interval overrides it');
});

test('dormant in a run: a quiet week means 6-hourly checks; a change puts the person straight back on 5 minutes', async () => {
	const w = world();
	await signUp(w);
	const t0 = Date.parse('2026-12-10T09:00:00Z');
	const at = (t) => run(w, { now: () => t });
	await at(t0); // first sync: active
	due(w);
	await at(t0 + 7 * DAY - 1);
	assert.equal(person(w).next_due, t0 + 7 * DAY - 1 + 60 * MIN, 'just short of a week: hourly');
	due(w);
	await at(t0 + 7 * DAY);
	assert.equal(person(w).next_due, t0 + 7 * DAY + 360 * MIN, 'a week with no change: every 6 hours');
	addPaper(w);
	due(w);
	const t1 = t0 + 9 * DAY;
	assert.equal((await at(t1)).people[0].created.length, 1);
	assert.equal(person(w).last_change_at, t1);
	assert.equal(person(w).next_due, t1 + 5 * MIN, 'a change: straight back to 5 minutes');
});

test('before any change, signing up counts as activity: nobody starts dormant', async () => {
	const w = world();
	await signUp(w);
	const t = Date.now();
	await run(w, { now: () => t }); // the first sync
	// As if no change had ever been seen: a sign-up 10 days ago is dormant, one 2 hours ago hourly.
	w.DB.raw.prepare('UPDATE zotero_people SET last_change_at = NULL, next_due = 0, created_at = ? WHERE user_id = ?').run(new Date(t - 10 * DAY).toISOString(), U);
	await run(w, { now: () => t });
	assert.equal(person(w).last_change_at, null, 'a 304: no change');
	assert.equal(person(w).next_due, t + 360 * MIN);
	w.DB.raw.prepare('UPDATE zotero_people SET created_at = ?, next_due = 0 WHERE user_id = ?').run(new Date(t - 2 * HOUR).toISOString(), U);
	await run(w, { now: () => t });
	assert.equal(person(w).next_due, t + 60 * MIN, 'signed up 2 hours ago: hourly');
});

// ---------- "I'm adding papers": the wake link ----------

test('wake: makes the person due now and active for an hour; each change Zotero reports extends it', async () => {
	const w = world();
	const s = await call(w, server.postStart, { key: USER_KEY });
	assert.match(s.body.wake, /^[A-Za-z0-9_-]{30,}$/, 'Start answers a wake token');
	assert.notEqual(s.body.wake, s.body.token, 'not the stop token');
	assert.equal(person(w).wake_hash, await core.wakeHash(s.body.wake), 'stored only as a hash');
	assert.ok(!JSON.stringify(person(w)).includes(s.body.wake));
	const t0 = Date.parse('2026-12-10T09:00:00Z');
	await run(w, { now: () => t0 }); // first sync
	// An hour and a half later the person is idle, next due on the hour.
	w.DB.raw.prepare('UPDATE zotero_people SET next_due = ? WHERE user_id = ?').run(t0 + 2 * HOUR, U);
	const t1 = t0 + 90 * MIN;
	const r = await call(w, server.postWake, { wake: s.body.wake }, { now: () => t1 });
	assert.deepEqual(r.body, { ok: true, woken: true }, 'the answer names nobody');
	assert.equal(person(w).next_due, 0, 'due at the next cron run');
	assert.equal(person(w).last_change_at, t1);
	const rr = await run(w, { now: () => t1 + 2 * MIN }); // the next cron run: a 304
	assert.equal(rr.people.length, 1);
	assert.equal(person(w).next_due, t1 + 7 * MIN, 'then every 5 minutes');
	// A change 50 minutes after the wake extends the hour from there.
	addPaper(w);
	due(w);
	await run(w, { now: () => t1 + 50 * MIN });
	assert.equal(person(w).last_change_at, t1 + 50 * MIN);
	due(w);
	await run(w, { now: () => t1 + 100 * MIN });
	assert.equal(person(w).next_due, t1 + 105 * MIN, 'still active 100 minutes after the wake');
	due(w);
	await run(w, { now: () => t1 + 110 * MIN });
	assert.equal(person(w).next_due, t1 + 170 * MIN, 'an hour after the last change: hourly');
});

test('wake: per person only; no way to wake or find anyone else; Stop ends it; the stop and wake tokens do not mix', async () => {
	const w = world();
	const s = await call(w, server.postStart, { key: USER_KEY });
	const enc = await core.encryptKey(SECRET, 'Rother0readonly0key00001');
	w.DB.raw.prepare("INSERT INTO zotero_people (user_id, username, display_name, key_enc, wake_hash, status, next_due, created_at, updated_at) VALUES (4242, 'o', 'Other', ?, ?, 'active', 999, 'x', 'x')").run(enc, await core.wakeHash('other0wake0token0000000000000001'));
	const other = () => w.DB.raw.prepare('SELECT * FROM zotero_people WHERE user_id = 4242').get();
	for (const [wake, status] of [['', 400], ['short', 400], ['x'.repeat(65), 400], ['../../../users', 400], [s.body.token, 404], ['A'.repeat(32), 404]]) {
		const r = await call(w, server.postWake, { wake });
		assert.equal(r.status, status, `wake ${JSON.stringify(wake).slice(0, 20)}`);
		assert.equal(r.body.ok, false);
		assert.ok(!/4242|Other|Example/.test(JSON.stringify(r.body)), 'names nobody');
	}
	assert.equal((await call(w, server.postWake, { user_id: 4242 })).status, 400, 'no other way to name a person');
	assert.equal(other().next_due, 999, 'the other person untouched');
	assert.equal(other().last_change_at, null);
	assert.equal(person(w).last_change_at, null, 'and nobody was woken by the bad tries');
	// The wake token cannot stop or read status.
	assert.equal((await call(w, server.postStop, { token: s.body.wake })).body.already, true);
	assert.equal(person(w).status, 'active');
	assert.equal((await call(w, server.postStatus, { token: s.body.wake })).body.status, 'unknown');
	// After Stop, the link wakes nothing.
	await call(w, server.postStop, { token: s.body.token });
	assert.equal(person(w).wake_hash, null);
	assert.equal((await call(w, server.postWake, { wake: s.body.wake })).status, 404);
	// Starting again gives a new link; the old one is dead.
	const again = await call(w, server.postStart, { key: USER_KEY });
	assert.equal((await call(w, server.postWake, { wake: s.body.wake })).status, 404);
	assert.equal((await call(w, server.postWake, { wake: again.body.wake })).body.woken, true);
});

test('wake: at most once a minute per person, and limited per address', async () => {
	const w = world();
	const s = await call(w, server.postStart, { key: USER_KEY });
	const t = Date.parse('2026-12-10T09:00:00Z');
	assert.equal((await call(w, server.postWake, { wake: s.body.wake }, { now: () => t, ip: '192.0.2.10' })).body.woken, true);
	w.DB.raw.prepare('UPDATE zotero_people SET next_due = 123, last_change_at = 5 WHERE user_id = ?').run(U);
	const soon = await call(w, server.postWake, { wake: s.body.wake }, { now: () => t + 59_999, ip: '192.0.2.10' });
	assert.equal(soon.status, 200);
	assert.deepEqual(soon.body, { ok: true, woken: false, already: true, retryInSeconds: 1 });
	assert.equal(person(w).next_due, 123, 'a second wake within the minute does nothing');
	assert.equal(person(w).last_change_at, 5);
	assert.equal((await call(w, server.postWake, { wake: s.body.wake }, { now: () => t + 60_000, ip: '192.0.2.10' })).body.woken, true, 'a minute later it works again');
	assert.equal(person(w).next_due, 0);
	// Guessing tokens from one address runs into the per-address limit.
	let last;
	for (let i = 0; i <= server.MAX_CHECKS_PER_HOUR; i++) last = await call(w, server.postWake, { wake: `guess${String(i).padStart(27, '0')}` }, { ip: '192.0.2.99' });
	assert.equal(last.status, 429);
});

// ---------- the "Open Zotero" link: wake, then on to zotero.org ----------

test('Open Zotero link: wakes, then opens the AMYBO closed collection on zotero.org (else the library); only ever zotero.org', () => {
	const tok = 'wake'.repeat(8); // a well-formed stand-in
	assert.equal(wl.OPEN_ZOTERO_LABEL, 'Zotero');
	assert.equal(wl.openZoteroLink('https://amybo.org', tok, '4NKIVFNP'), `https://amybo.org/zotero/sync/#wake=${tok}&c=4NKIVFNP`);
	assert.equal(wl.openZoteroLink('https://amybo.org', tok, null), `https://amybo.org/zotero/sync/#wake=${tok}`);
	assert.deepEqual(wl.readOpenZoteroFragment(`#wake=${tok}&c=4NKIVFNP`), { token: tok, to: 'https://www.zotero.org/mylibrary/collections/4NKIVFNP' });
	assert.deepEqual(wl.readOpenZoteroFragment(`#wake=${tok}`), { token: tok, to: 'https://www.zotero.org/mylibrary' });
	assert.equal(wl.readOpenZoteroFragment('#stop=x'), null, 'not an Open Zotero link');
	for (const c of ['../../evil', 'https://evil.example', '4nkivfnp', '4NKIVFN', '4NKIVFNP/../../x']) {
		assert.equal(wl.readOpenZoteroFragment(`#wake=${tok}&c=${encodeURIComponent(c)}`).to, 'https://www.zotero.org/mylibrary', `c=${c}: never elsewhere`);
	}
	assert.equal(wl.readOpenZoteroFragment('#wake=bad&c=4NKIVFNP').token, null, 'a malformed token is not sent');
});

test('Open Zotero link: goes on to Zotero whether the wake worked, was limited, failed or hung', async () => {
	const link = { token: 'wake'.repeat(8), to: 'https://www.zotero.org/mylibrary/collections/4NKIVFNP' };
	const reply = (status, body) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
	assert.deepEqual(await wl.wakeThenOpen(reply(200, { ok: true, woken: true }), link), { to: link.to, woke: 'yes' });
	assert.deepEqual(await wl.wakeThenOpen(reply(200, { ok: true, woken: false, already: true }), link), { to: link.to, woke: 'already' });
	assert.deepEqual(await wl.wakeThenOpen(reply(404, { ok: false, error: 'x' }), link), { to: link.to, woke: 'failed' });
	assert.deepEqual(await wl.wakeThenOpen(reply(429, { ok: false }), link), { to: link.to, woke: 'failed' });
	assert.deepEqual(await wl.wakeThenOpen(async () => { throw new TypeError('offline'); }, link), { to: link.to, woke: 'failed' });
	assert.deepEqual(await wl.wakeThenOpen(async () => new Response('<html>', { status: 502 }), link), { to: link.to, woke: 'failed' });
	const hung = (_u, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
	const t = Date.now();
	assert.deepEqual(await wl.wakeThenOpen(hung, link, 50), { to: link.to, woke: 'failed' });
	assert.ok(Date.now() - t < 1000, 'gives up quickly');
	let called = false;
	assert.deepEqual(await wl.wakeThenOpen(async () => { called = true; }, { token: null, to: link.to }), { to: link.to, woke: 'failed' });
	assert.equal(called, false, 'no token: no request, still on to Zotero');
});

test('Open Zotero link: Start answers the collection key for it (null without a collection)', async () => {
	const w = world();
	const s = await call(w, server.postStart, { key: USER_KEY });
	assert.equal(s.body.collectionKey, CK);
	assert.equal(wl.readOpenZoteroFragment(wl.openZoteroLink('https://amybo.org', s.body.wake, s.body.collectionKey).split('/zotero/sync/')[1]).to, `https://www.zotero.org/mylibrary/collections/${CK}`);
	w.z.user.collections.clear();
	const again = await call(w, server.postStart, { key: USER_KEY });
	assert.equal(again.body.collectionKey, null);
	assert.equal(wl.openZoteroLink('https://amybo.org', again.body.wake, again.body.collectionKey), `https://amybo.org/zotero/sync/#wake=${again.body.wake}`);
});

test('wake from the slow tier: a dormant person is checked at the next run, then every 5 minutes for the hour', async () => {
	const w = world();
	const s = await call(w, server.postStart, { key: USER_KEY });
	const t0 = Date.parse('2026-12-10T09:00:00Z');
	await run(w, { now: () => t0 });
	due(w);
	await run(w, { now: () => t0 + 8 * DAY });
	assert.equal(person(w).next_due, t0 + 8 * DAY + 360 * MIN, 'dormant: every 6 hours');
	const tw = t0 + 8 * DAY + 10 * MIN;
	assert.equal((await call(w, server.postWake, { wake: s.body.wake }, { now: () => tw })).body.woken, true);
	assert.equal(person(w).next_due, 0, 'due at the next cron run');
	const r = await run(w, { now: () => tw + 3 * MIN });
	assert.equal(r.people.length, 1);
	assert.equal(person(w).next_due, tw + 8 * MIN, 'straight back on 5-minute checks');
	due(w);
	await run(w, { now: () => tw + 61 * MIN });
	assert.equal(person(w).next_due, tw + 121 * MIN, 'an hour after the wake with no change: hourly, not dormant');
});

// ---------- sub-folders: matched to the group's folders, else one Incoming folder (Martin, 10 Dec 2026) ----------

const tree = (list) => F.folderTree(list.map(([key, name, parent]) => ({ key, data: { name, parentCollection: parent ?? false } })));

test('folders: names match forgivingly: case, spaces, punctuation, & as and, a trailing plural s', () => {
	for (const [a, b] of [['Yeast', 'yeasts'], ['  Fermentation ', 'fermentation'], ['Gas & Liquid', 'gas and liquid'], ['H2-oxidising bacteria', 'H2 oxidising bacterium'.replace('bacterium', 'bacteria')], ['Food: safety!', 'food safety'], ['Café', 'cafe']]) {
		assert.equal(F.normName(a), F.normName(b), `${a} = ${b}`);
	}
	assert.notEqual(F.normName('Glass'), F.normName('Glas'), 'a double s is not a plural');
	assert.notEqual(F.normName('Yeast'), F.normName('Yeast extract'));
});

test('folders: the full path first, then the folder\'s name if only one group folder has it, then the nearest ancestor', () => {
	const g = tree([
		['GFERM001', 'Fermentation'], ['GYEAST01', 'Yeasts', 'GFERM001'], ['GBACT001', 'Bacteria', 'GFERM001'],
		['GREVW001', 'Reviews'], ['GBACT002', 'Bacteria', 'GREVW001'], ['GPROT001', 'Protein & Food'],
	]);
	assert.deepEqual(F.matchFolder(g, ['Fermentation', 'Yeast']), { key: 'GYEAST01', how: 'path', depth: 2 });
	assert.deepEqual(F.matchFolder(g, ['Fermentation', 'bacteria']), { key: 'GBACT001', how: 'path', depth: 2 }, 'the full path wins over an ambiguous name');
	assert.deepEqual(F.matchFolder(g, ['Misc', 'Yeast']), { key: 'GYEAST01', how: 'name', depth: 2 }, 'the name, found anywhere, when only one group folder has it');
	assert.deepEqual(F.matchFolder(g, ['Reviews', 'Archaea']), { key: 'GREVW001', how: 'path', depth: 1 }, 'no Archaea: the nearest ancestor');
	assert.deepEqual(F.matchFolder(g, ['Misc', 'Bacteria']), null, 'two Bacteria folders and no ancestor match: no match');
	assert.deepEqual(F.matchFolder(g, ['Protein and food']), { key: 'GPROT001', how: 'path', depth: 1 });
	assert.equal(F.matchFolder(g, ['zz sync test']), null);
	assert.equal(F.matchFolder(g, []), null, 'AMYBO closed itself is not a folder to match');
	assert.equal(F.findFolderByName(tree([['SUB00001', 'Incoming closed access', 'GREVW001'], ['TOP00001', 'incoming  closed-access']]), 'Incoming closed access'), 'TOP00001', 'Incoming found by name, top level first');
});

test('folders: filing: several folders, AMYBO closed itself, no match to Incoming (asked for only then), an ancestor reported', async () => {
	const g = tree([['GFERM001', 'Fermentation'], ['GYEAST01', 'Yeast', 'GFERM001']]);
	let asked = 0;
	const incomingKey = async () => (asked++, 'GINCOM01');
	assert.deepEqual(await F.fileInto({ paths: [['Fermentation', 'Yeast']], group: g, incomingKey }), { targets: ['GYEAST01'], unmatched: [], incoming: false });
	assert.equal(asked, 0, 'Incoming is not looked for (or made) unless needed');
	assert.deepEqual(await F.fileInto({ paths: [[]], group: g, rootCollection: 'GROOT001', incomingKey }), { targets: ['GROOT001'], unmatched: [], incoming: false });
	assert.deepEqual(await F.fileInto({ paths: [['zz sync test'], ['Fermentation', 'Yeast'], ['Fermentation', 'Archaea']], group: g, incomingKey }), { targets: ['GFERM001', 'GINCOM01', 'GYEAST01'], unmatched: ['Fermentation › Archaea', 'zz sync test'], incoming: true });
	assert.deepEqual(await F.fileInto({ paths: [['zz sync test']], group: g, incomingKey: null }), { targets: [], unmatched: ['zz sync test'], incoming: false }, 'already filed by hand: not into Incoming, still reported');
});

/** The fixture's person with folders: AMYBO closed › Fermentation › Yeasts › Deep, › zz sync test; the group with Fermentation › Yeast and Bacteria. */
function folderWorld() {
	const w = world();
	w.z.addCollection(w.z.user, 'FERM0001', 'Fermentation', CK);
	w.z.addCollection(w.z.user, 'YEAST001', 'Yeasts', 'FERM0001');
	w.z.addCollection(w.z.user, 'DEEP0001', 'Deep', 'YEAST001');
	w.z.addCollection(w.z.user, 'ZZTEST01', 'zz sync test', CK);
	w.z.addCollection(w.z.user, 'BACT0001', 'Bacteria', 'FERM0001');
	w.z.addCollection(w.z.user, 'OTHER001', 'Not AMYBO', false);
	w.z.addCollection(w.z.group, 'GFERM001', 'Fermentation');
	w.z.addCollection(w.z.group, 'GYEAST01', 'Yeast', 'GFERM001');
	w.z.addCollection(w.z.group, 'GBACT001', 'Bacteria', 'GFERM001');
	return w;
}
const paper = (w, key, collections, title = `Paper ${key}`) => w.z.user.put(key, { itemType: 'journalArticle', title, creators: [], DOI: `10.9999/${key.toLowerCase()}`, date: '2026', tags: [], collections, relations: {} });
const groupCopy = (w, key) => w.z.group.objects.get(itemRow(w, key).group_key).data;
const groupFolderNames = (w) => [...w.z.group.collections.values()].map((c) => c.data.name).sort();

test('folders in a run: sub-folders read at any depth; copies filed in the matching group folder; a paper in two folders goes in both', async () => {
	const w = folderWorld();
	await signUp(w);
	paper(w, 'PAPYEAST', ['YEAST001']);
	paper(w, 'PAPDEEP1', ['DEEP0001']);
	paper(w, 'PAPTWO01', ['YEAST001', 'BACT0001']);
	paper(w, 'PAPOUT01', ['OTHER001']);
	const r = (await run(w)).people[0];
	assert.ok(r.created.some((c) => c.key === 'PAPDEEP1'), 'three levels down is read');
	assert.ok(!r.created.some((c) => c.key === 'PAPOUT01'), 'a folder outside AMYBO closed is not');
	assert.deepEqual(groupCopy(w, 'PAPYEAST').collections, ['GYEAST01'], 'Fermentation › Yeasts = Fermentation › Yeast');
	assert.deepEqual(groupCopy(w, 'PAPDEEP1').collections, ['GYEAST01'], 'no Deep in the group: the nearest ancestor');
	assert.deepEqual(r.unmatched, ['Fermentation › Yeasts › Deep'], 'and the path is reported');
	assert.deepEqual([...groupCopy(w, 'PAPTWO01').collections].sort(), ['GBACT001', 'GYEAST01']);
	assert.deepEqual(groupFolderNames(w), ['Bacteria', 'Fermentation', 'Yeast'], 'all matched: no folder made');
	assert.equal(itemRow(w, 'PAPTWO01').folders, JSON.stringify(['BACT0001', 'YEAST001']));
	// Martin's five papers sit in AMYBO closed itself: their copies' folders are left as they were.
	for (const k of ['5HWMRI4T', 'UYRZF86C']) assert.deepEqual(groupCopy(w, k).collections, FX.group.find((o) => o.key === itemRow(w, k).group_key).data.collections);
});

test('folders: no match: one Incoming folder (made once, then reused), the path reported to the admin once with its count, and on the status page', async () => {
	const w = folderWorld();
	const s = await call(w, server.postStart, { key: USER_KEY });
	paper(w, 'PAPZZ001', ['ZZTEST01']);
	paper(w, 'PAPZZ002', ['ZZTEST01']);
	await run(w);
	const incoming = [...w.z.group.collections.values()].filter((c) => c.data.name === 'Incoming closed access');
	assert.equal(incoming.length, 1, 'one Incoming folder');
	assert.deepEqual(groupCopy(w, 'PAPZZ001').collections, [incoming[0].key]);
	assert.deepEqual(groupCopy(w, 'PAPZZ002').collections, [incoming[0].key]);
	assert.deepEqual(groupFolderNames(w), ['Bacteria', 'Fermentation', 'Incoming closed access', 'Yeast'], 'no other folder made');
	let mail = outbox(w).filter((m) => /no match/.test(m.subject));
	assert.equal(mail.length, 1);
	assert.match(mail[0].text_body, /"zz sync test" \(Example Member\): 2 papers so far/);
	// Another paper later: the same folder is reused, and nobody is told again.
	paper(w, 'PAPZZ003', ['ZZTEST01']);
	due(w);
	await run(w);
	assert.equal([...w.z.group.collections.values()].filter((c) => c.data.name === 'Incoming closed access').length, 1);
	assert.deepEqual(groupCopy(w, 'PAPZZ003').collections, [incoming[0].key]);
	assert.equal(outbox(w).filter((m) => /no match/.test(m.subject)).length, 1, 'told once');
	const st = await call(w, server.postStatus, { token: s.body.token });
	assert.deepEqual(st.body.unmatched, [{ path: 'zz sync test', papers: 3 }]);
	// Martin then makes a matching group folder: he is told once; the papers in Incoming are not moved.
	w.z.addCollection(w.z.group, 'GZZTEST1', 'ZZ Sync Tests');
	due(w);
	await run(w);
	mail = outbox(w).filter((m) => /now has a match/.test(m.subject));
	assert.equal(mail.length, 1);
	assert.match(mail[0].text_body, /"zz sync test" now matches a group folder\. 3 papers from it are still in "Incoming closed access"/);
	assert.deepEqual(groupCopy(w, 'PAPZZ001').collections, [incoming[0].key], 'not moved');
	// A new paper there now goes to the new folder.
	paper(w, 'PAPZZ004', ['ZZTEST01']);
	due(w);
	await run(w);
	assert.deepEqual(groupCopy(w, 'PAPZZ004').collections, ['GZZTEST1']);
});

test('folders: a paper moved to another sub-folder is seen; the new folder is added, none taken away, folders added in the group kept', async () => {
	const w = folderWorld();
	await signUp(w);
	paper(w, 'PAPMOVE1', ['YEAST001']);
	await run(w);
	assert.deepEqual(groupCopy(w, 'PAPMOVE1').collections, ['GYEAST01']);
	// Someone files the copy in a group folder by hand too.
	w.z.addCollection(w.z.group, 'GHAND001', 'Hand picked');
	const gk = itemRow(w, 'PAPMOVE1').group_key;
	w.z.group.edit(gk, { collections: ['GYEAST01', 'GHAND001'] });
	// A change elsewhere in the paper, folders the same: its group folders are left alone.
	w.z.user.edit('PAPMOVE1', { title: 'Paper PAPMOVE1, edited' });
	due(w);
	await run(w);
	assert.deepEqual([...groupCopy(w, 'PAPMOVE1').collections].sort(), ['GHAND001', 'GYEAST01']);
	// Moved from Yeasts to Bacteria (in Zotero that changes the paper's version).
	w.z.user.edit('PAPMOVE1', { collections: ['BACT0001'] });
	due(w);
	const r = (await run(w)).people[0];
	assert.ok(r.updated.some((u) => u.key === 'PAPMOVE1'), 'the move is seen');
	assert.deepEqual([...groupCopy(w, 'PAPMOVE1').collections].sort(), ['GBACT001', 'GHAND001', 'GYEAST01'], 'added, nothing removed');
	assert.equal(itemRow(w, 'PAPMOVE1').folders, JSON.stringify(['BACT0001']));
	// Moved to a folder with no match: a copy already filed does not also go into Incoming; the path is still reported.
	w.z.user.edit('PAPMOVE1', { collections: ['ZZTEST01'] });
	due(w);
	const r2 = (await run(w)).people[0];
	assert.deepEqual(r2.unmatched, ['zz sync test']);
	assert.ok(!groupFolderNames(w).includes('Incoming closed access'), 'no Incoming folder needed or made');
	assert.deepEqual([...groupCopy(w, 'PAPMOVE1').collections].sort(), ['GBACT001', 'GHAND001', 'GYEAST01']);
	// Moved out of AMYBO closed altogether: removed as before, the copy kept.
	w.z.user.edit('PAPMOVE1', { collections: ['OTHER001'] });
	due(w);
	const r3 = (await run(w)).people[0];
	assert.ok(r3.removed.some((x) => x.key === 'PAPMOVE1'));
	assert.ok(w.z.group.objects.has(gk));
});

test('folders: a 304 still costs one request and reads no folders; a change reads the folder tree once', async () => {
	const w = folderWorld();
	await signUp(w);
	await run(w);
	w.z.calls.length = 0;
	due(w);
	const r = await run(w);
	assert.equal(r.requests, 2, 'the group and the person: two 304s');
	assert.ok(!w.z.calls.some((c) => /\/collections\?/.test(c.path)), 'no folder list read');
	paper(w, 'PAPYEAS2', ['YEAST001']);
	w.z.calls.length = 0;
	due(w);
	await run(w);
	assert.equal(w.z.calls.filter((c) => /^\/users\/\d+\/collections\?/.test(c.path)).length, 1, 'the person\'s folders once');
	assert.equal(w.z.calls.filter((c) => /^\/groups\/\d+\/collections\?/.test(c.path)).length, 1, 'the group\'s folders once');
});

// ---------- review findings (10 Dec 2026): regression tests ----------

test('review 1: a PUT never moves the indexed group version on; a paper added by hand meanwhile is indexed and linked, not duplicated', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	// Next run: one of Martin's papers is edited (a PUT to its group copy) and gets a new note (a create after the PUT).
	w.z.user.edit('5HWMRI4T', { title: 'Edited title of the first paper' });
	w.z.user.put('NEWNOTE9', { itemType: 'note', parentItem: '5HWMRI4T', note: '<p>A new note.</p>', tags: [], collections: [], relations: {} });
	// Someone adds a paper to the group by hand just before the PUT, linked to a paper Martin adds later.
	w.z.beforeWrite = ({ method }) => {
		assert.equal(method, 'PUT');
		w.z.group.put('HANDMADE', { itemType: 'journalArticle', title: 'Added by hand in the group before it was in AMYBO closed', DOI: '10.9999/hand.1', tags: [], collections: [], relations: { 'owl:sameAs': core.userItemUri(U, 'LATERPAP') } });
	};
	due(w);
	const r = await run(w);
	assert.ok(r.people[0].updated.some((u) => u.key === '5HWMRI4T'));
	assert.equal(r.people[0].notesCreated, 1);
	assert.ok(w.DB.raw.prepare("SELECT 1 FROM zotero_group_index WHERE group_key = 'HANDMADE'").get(), 'the hand-made item is in the index');
	assert.ok(Number(w.DB.raw.prepare("SELECT value FROM zotero_meta WHERE name = 'group_version'").get().value) >= w.z.group.objects.get('HANDMADE').version);
	// Martin then adds that paper to AMYBO closed: linked to the hand-made copy, not made again.
	addPaper(w, { key: 'LATERPAP', title: 'Added by hand in the group before it was in AMYBO closed', doi: '10.9999/hand.1' });
	due(w);
	const r2 = (await run(w)).people[0];
	assert.equal(r2.created.length, 0);
	assert.equal(itemRow(w, 'LATERPAP').group_key, 'HANDMADE');
	assert.equal(groupTops(w).filter((o) => o.data.DOI === '10.9999/hand.1').length, 1);
});

/** A person with n folders under AMYBO closed, one paper in the last. */
function manyFolders(w, n) {
	for (let i = 0; i < n; i++) w.z.addCollection(w.z.user, `FOLD${String(i).padStart(4, '0')}`, `Folder ${i}`, CK);
	w.z.user.put('DEEPPAPR', { itemType: 'journalArticle', title: 'A paper in the last of many folders', DOI: '10.9999/many.1', tags: [], collections: [`FOLD${String(n - 1).padStart(4, '0')}`], relations: {} });
}

test('review 2: 40 folders: the first full look spans runs and resumes; after it a change costs a handful of requests', async () => {
	const w = world();
	manyFolders(w, 40);
	await signUp(w);
	const r1 = await run(w, { budget: 20 });
	assert.ok(r1.people[0].outOfBudget, 'out of requests part way through the first look');
	const scan = JSON.parse(person(w).scan);
	assert.ok(scan.done.length >= 10 && scan.done.length < 41, `progress saved: ${scan.done.length} folders`);
	for (let i = 0; i < 6 && (person(w).scan || person(w).pending); i++) { due(w); await run(w, { budget: 20 }); }
	assert.equal(person(w).scan, null);
	assert.ok(itemRow(w, 'DEEPPAPR')?.group_key, 'the paper in the 40th folder is shared');
	assert.equal(JSON.parse(person(w).subtree).length, 41);
	// From now on: a change is found in one request for the whole library, not one per folder.
	w.z.user.edit('DEEPPAPR', { title: 'A paper in the last of many folders, edited' });
	w.z.calls.length = 0;
	due(w);
	const r = await run(w);
	assert.ok(r.people[0].updated.some((u) => u.key === 'DEEPPAPR'));
	const detect = w.z.calls.filter((c) => c.path.startsWith(`/users/${U}/`) && !/itemKey=|\/children/.test(c.path));
	assert.ok(detect.length <= 3, `detection: ${detect.map((c) => c.path).join(' ')}`);
});

test('review 2: a change outside AMYBO closed is not activity; a change inside is', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	w.DB.raw.exec('UPDATE zotero_people SET last_change_at = 1');
	w.z.addCollection(w.z.user, 'ELSEWHER', 'Not shared', false);
	w.z.user.put('OTHERPAP', { itemType: 'journalArticle', title: 'A paper elsewhere in the library', tags: [], collections: ['ELSEWHER'], relations: {} });
	due(w);
	await run(w);
	assert.equal(person(w).last_change_at, 1, 'not active: nothing shared changed');
	addPaper(w);
	due(w);
	await run(w);
	assert.ok(person(w).last_change_at > Date.now() - 60_000, 'active');
});

test('review 2: one person with a lot to do cannot take the whole run; the others are checked too', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	for (let i = 0; i < 30; i++) addPaper(w, { key: `LOTS${String(i).padStart(4, '0')}`, title: `Paper number ${i} of a large first sync`, doi: `10.9999/lots.${i}` });
	w.DB.raw.exec(`UPDATE zotero_people SET last_change_at = ${Date.now()}`);
	const enc = await core.encryptKey(SECRET, 'Rother0readonly0key00001');
	const ins = w.DB.raw.prepare("INSERT INTO zotero_people (user_id, username, display_name, key_enc, collection_key, status, lib_version, subtree, next_due, created_at, updated_at) VALUES (?, 'p', 'P', ?, 'COLL0001', 'active', 5, '[\"COLL0001\"]', 0, 'x', 'x')");
	for (let i = 0; i < 3; i++) ins.run(3000 + i, enc);
	const asked = [];
	const fetch = async (url, init) => {
		const m = /\/users\/(\d+)\//.exec(url);
		if (m && Number(m[1]) !== U) { asked.push(Number(m[1])); return new Response(null, { status: 304, headers: { 'Last-Modified-Version': '5' } }); }
		return w.z.fetch(url, init);
	};
	due(w);
	const r = await runZoteroSync(w.env, { fetch, budget: 30 });
	assert.equal(r.people[0].userId, U, 'the busy person first');
	assert.ok(r.people[0].left > 0, 'with work left over');
	assert.deepEqual(asked, [3000, 3001, 3002], 'and everyone else still checked');
});

/** A paper in AMYBO closed with one note of its own (addPaper reuses its children's keys). */
function paperWithNote(w, key, title) {
	w.z.user.put(key, { itemType: 'journalArticle', title, DOI: `10.9999/${key.toLowerCase()}`, date: '2026', creators: [], tags: [], collections: [CK], relations: {} });
	w.z.user.put(`N${key.slice(1)}`, { itemType: 'note', parentItem: key, note: `<p>Notes on ${title}.</p>`, tags: [], collections: [], relations: {} });
}

test('review 3: a paper that keeps failing is given up on after 5 tries (admin told once); new papers keep syncing meanwhile', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	paperWithNote(w, 'BADPAPR1', 'A paper whose notes cannot be read');
	let tries = 0;
	const fetch = async (url, init) => {
		if (url.includes('/items/BADPAPR1/children')) { tries++; return new Response('Bad request', { status: 400 }); }
		return w.z.fetch(url, init);
	};
	due(w);
	await runZoteroSync(w.env, { fetch });
	assert.equal(tries, 1);
	assert.deepEqual(JSON.parse(person(w).failures), { BADPAPR1: 1 });
	assert.equal(person(w).pending, null, 'not blocking: nothing pending');
	// A new paper arrives meanwhile: found and shared at the next check, alongside the retry.
	paperWithNote(w, 'GOODPAP1', 'A good paper added after the bad one');
	due(w);
	const r2 = (await runZoteroSync(w.env, { fetch })).people[0];
	assert.ok(r2.created.some((c) => c.key === 'GOODPAP1'));
	assert.equal(tries, 2);
	for (let i = 0; i < 5; i++) { due(w); await runZoteroSync(w.env, { fetch }); }
	assert.equal(tries, 5, 'five tries, then no more');
	assert.equal(person(w).failures, null);
	assert.equal(itemRow(w, 'BADPAPR1').state, 'failed');
	const mail = outbox(w).filter((m) => /could not be shared/.test(m.subject));
	assert.equal(mail.length, 1);
	assert.match(mail[0].text_body, /A paper whose notes cannot be read \(BADPAPR1\)/);
	// Changed by the person: tried again.
	w.z.user.edit('BADPAPR1', { title: 'A paper whose notes cannot be read, edited' });
	due(w);
	await runZoteroSync(w.env, { fetch });
	assert.equal(tries, 6);
});

test('review 5: a paper that failed is still retried when the run is then cut short (Zotero asks us to wait)', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	paperWithNote(w, 'BADPAPR2', 'A paper that fails once in this run');
	paperWithNote(w, 'PAUSEPAP', 'A paper during which Zotero asks us to wait');
	let bad = 0, paused = false;
	const fetch = async (url, init) => {
		if (url.includes('/items/BADPAPR2/children')) { bad++; if (bad === 1) return new Response('Bad request', { status: 400 }); }
		if (url.includes('/items/PAUSEPAP/children') && !paused) { paused = true; return new Response('Too many requests', { status: 429, headers: { 'retry-after': '1' } }); }
		return w.z.fetch(url, init);
	};
	due(w);
	await runZoteroSync(w.env, { fetch });
	assert.ok(paused);
	assert.deepEqual(JSON.parse(person(w).failures), { BADPAPR2: 1 }, 'the failure is kept');
	w.DB.raw.exec("DELETE FROM zotero_meta WHERE name = 'pause_until'");
	due(w);
	await runZoteroSync(w.env, { fetch });
	assert.equal(bad, 2, 'tried again');
	assert.ok(itemRow(w, 'BADPAPR2').group_key);
	assert.ok(itemRow(w, 'PAUSEPAP').group_key);
	assert.equal(person(w).failures, null);
});

test('review 6: an unmatched folder is reported even when the run that filed it is cut short', async () => {
	const w = folderWorld();
	await signUp(w);
	paper(w, 'PAPZZ0A1', ['ZZTEST01']);
	paper(w, 'PAPZZ0A2', ['ZZTEST01']);
	let paused = false, posts = 0;
	const fetch = async (url, init) => {
		// The second paper's create: Zotero asks us to wait.
		if (/\/groups\/\d+\/items$/.test(new URL(url).pathname) && (init?.method ?? 'GET') === 'POST' && ++posts === 2) {
			paused = true;
			return new Response('Too many requests', { status: 429, headers: { 'retry-after': '1' } });
		}
		return w.z.fetch(url, init);
	};
	await runZoteroSync(w.env, { fetch });
	assert.ok(paused, 'the run was cut short');
	assert.equal([itemRow(w, 'PAPZZ0A1'), itemRow(w, 'PAPZZ0A2')].filter((r) => r?.unmatched).length, 1, 'one paper filed before the pause');
	assert.equal(outbox(w).filter((m) => /no match/.test(m.subject)).length, 1, 'reported anyway');
});

test('review 4: the run lock is dropped even when D1 fails in the final clean-up', async () => {
	const w = world();
	await signUp(w);
	w.z.backoffOnce = 30; // so the clean-up writes pause_until
	const prepare = w.DB.prepare.bind(w.DB);
	w.DB.prepare = (q) => {
		if (/INSERT INTO zotero_meta \(name, value\) VALUES \(\?, \?\)/.test(q)) throw new Error('D1 is down');
		return prepare(q);
	};
	await assert.rejects(run(w), /D1 is down/);
	w.DB.prepare = prepare;
	assert.equal(w.DB.raw.prepare("SELECT value FROM zotero_meta WHERE name = 'run_lock'").get(), undefined, 'no lock left behind');
});

test('review 4: D1 queries a run are counted and capped; the work carries on next run', async () => {
	const w = world();
	await signUp(w);
	await run(w);
	for (let i = 0; i < 12; i++) addPaper(w, { key: `DONE${String(i).padStart(4, '0')}`, title: `Paper number ${i} for the D1 cap`, doi: `10.9999/d1.${i}` });
	w.env.ZOTERO_MAX_D1 = '40';
	due(w);
	const r = await run(w);
	assert.ok(r.d1 < 250, `D1 queries: ${r.d1}`);
	assert.ok(r.people[0].left > 0, 'stopped with work left');
	for (let i = 0; i < 10 && person(w).pending; i++) { due(w); await run(w); }
	assert.equal(person(w).pending, null);
	for (let i = 0; i < 12; i++) assert.ok(itemRow(w, `DONE${String(i).padStart(4, '0')}`).group_key);
	delete w.env.ZOTERO_MAX_D1;
	// Without the cap, a first sync of Martin's five papers plus 12 new ones: well under 1,000.
	const w2 = world();
	await signUp(w2);
	for (let i = 0; i < 12; i++) addPaper(w2, { key: `DTWO${String(i).padStart(4, '0')}`, title: `Paper number ${i} for the D1 count`, doi: `10.9999/d2.${i}` });
	const r2 = await run(w2, { budget: 500 });
	assert.ok(r2.d1 < 700, `D1 queries for a first sync of 17 papers: ${r2.d1}`);
});

// ---------- the other way to sign up: a private group of one's own (10 Dec 2026) ----------

const OWN = 7000001; // the person's own private group (placeholder id)
const GROUP_READ_KEY = 'Rgroup0readonly0key00001';

test('key kinds: personal library or one private group; each refusal says what to change', () => {
	const id = { userID: 5 };
	const k = (access) => core.classifyKey({ ...id, access }, G);
	// Personal: as before.
	assert.deepEqual([k(READ_ONLY).ok, k(READ_ONLY).kind, k(READ_ONLY).source], [true, 'personal', 'users/5']);
	assert.equal(k({ user: { library: true, notes: true, write: true } }).ok, false);
	assert.match(k({ user: { library: true } }).problems.join(), /notes/);
	// Group: read-only on exactly one group that is not AMYBO, nothing personal.
	const one = k({ groups: { [OWN]: { library: true, write: false } } });
	assert.deepEqual([one.ok, one.kind, one.source], [true, 'group', `groups/${OWN}`]);
	const write = k({ groups: { [OWN]: { library: true, write: true } } });
	assert.equal(write.ok, false);
	assert.match(write.problems.join(), /Read Only/);
	const two = k({ groups: { [OWN]: { library: true }, 7000002: { library: true } } });
	assert.equal(two.ok, false);
	assert.match(two.problems.join(), /2 groups/);
	const all = k({ groups: { all: { library: true } } });
	assert.equal(all.ok, false);
	assert.match(all.problems.join(), /Default Group Permissions to None/);
	const amybo = k({ groups: { [G]: { library: true } } });
	assert.equal(amybo.ok, false);
	assert.match(amybo.problems.join(), /the AMYBO group itself/);
	const nothing = k({});
	assert.equal(nothing.ok, false);
	assert.match(nothing.problems.join(), /cannot read anything/);
	// A key with personal access is a personal key, whatever groups it can also read (and they are mentioned).
	const both = k({ user: { library: true, notes: true }, groups: { [OWN]: { library: true } } });
	assert.deepEqual([both.ok, both.kind], [true, 'personal']);
	assert.match(both.extras.join(), /also read your groups/);
});

test('relations: a group source is linked in the group-item form, and found again that way', async () => {
	const src = { key: 'SRCKEY01', data: { itemType: 'journalArticle', title: 'A paper in a private group', tags: [], collections: [], relations: {} } };
	const out = core.mapItem(src, { userId: 5, source: `groups/${OWN}` });
	assert.deepEqual(core.relationList(out.relations), [`http://zotero.org/groups/${OWN}/items/SRCKEY01`]);
	assert.equal(core.sourceItemUri(5, 'SRCKEY01'), 'http://zotero.org/users/5/items/SRCKEY01', 'a number is a personal library');
	const note = core.mapNote({ key: 'NOTE0001', data: { itemType: 'note', note: '<p>n</p>', tags: [] } }, 'GRPKEY01', { userId: 5, source: `groups/${OWN}` });
	assert.deepEqual(core.relationList(note.relations), [`http://zotero.org/groups/${OWN}/items/NOTE0001`]);
	const copy = { key: 'GRPKEY01', version: 1, parent: null, itemType: 'journalArticle', doi: null, titleKey: null, sameAs: [`http://zotero.org/groups/${OWN}/items/SRCKEY01`], trashed: false, data: {} };
	const look = { byKey: () => undefined, bySameAs: (u) => (copy.sameAs.includes(u) ? [copy] : []), byDoi: () => [], byTitle: () => [] };
	assert.equal((await core.findGroupCopy(src, `groups/${OWN}`, G, look)).kind, 'linked-from-group');
	assert.equal((await core.findGroupCopy(src, 5, G, look)).kind, 'none', 'the same key in a personal library is another item');
	// A paper dragged from the AMYBO group into the person's group carries the AMYBO copy's URI: linked from the source.
	const dragged = { ...src, data: { ...src.data, relations: { 'owl:sameAs': `http://zotero.org/groups/${G}/items/GRPKEY01` } } };
	const look2 = { ...look, byKey: (k) => (k === 'GRPKEY01' ? copy : undefined), bySameAs: () => [] };
	assert.equal((await core.findGroupCopy(dragged, `groups/${OWN}`, G, look2)).kind, 'linked-from-source');
});

/** A world where the person shares from a private group of their own: two folders (one matching), papers in each. */
function groupWorld(meta = {}) {
	const own = new Library('group', OWN, [], 10);
	own.meta = { owner: U, type: 'Private', libraryReading: 'members', ...meta };
	const z = new FakeZotero({
		keys: {
			[GROUP_READ_KEY]: { userID: U, username: 'example', displayName: 'Example Member', access: { groups: { [OWN]: { library: true, write: false } } } },
			[GROUP_KEY]: { userID: 2, username: 'admin', access: { user: { library: true }, groups: { [G]: { library: true, write: true } } } },
		},
		user: new Library('user', U, [], 1),
		group: new Library('group', G, FX.group, FX.groupVersion),
		collections: [],
		libraries: [own],
	});
	z.addCollection(own, 'OFERM001', 'Fermentation');
	z.addCollection(own, 'OYEAST01', 'Yeasts', 'OFERM001');
	z.addCollection(own, 'OZZTEST1', 'zz sync test');
	z.addCollection(z.group, 'GFERM001', 'Fermentation');
	z.addCollection(z.group, 'GYEAST01', 'Yeast', 'GFERM001');
	z.group.meta = AMYBO_GROUP();
	const w0 = world();
	return { ...w0, z, own };
}
const ownPaper = (w, key, collections, extra = {}) => w.own.put(key, { itemType: 'journalArticle', title: `Group paper ${key}`, DOI: `10.9999/${key.toLowerCase()}`, date: '2026', creators: [], tags: [], collections, relations: {}, ...extra });
const groupCopyOf = (w, key) => w.z.group.objects.get(w.DB.raw.prepare('SELECT group_key FROM zotero_items WHERE source_key = ?').get(key).group_key);

test('group sign-up: check names the group and lists all its papers; start stores the source', async () => {
	const w = groupWorld();
	ownPaper(w, 'OPAPER01', []);
	ownPaper(w, 'OPAPER02', ['OYEAST01']);
	const c = await call(w, server.postCheck, { key: GROUP_READ_KEY });
	assert.equal(c.status, 200);
	assert.equal(c.body.kind, 'group');
	assert.equal(c.body.group.id, OWN);
	assert.equal(c.body.collection.total, 2, 'the whole group, folders included');
	assert.deepEqual(c.body.access.extras, [], 'private and only theirs: nothing to warn about');
	const s = await call(w, server.postStart, { key: GROUP_READ_KEY });
	assert.equal(s.body.ok, true);
	assert.equal(s.body.groupId, OWN);
	assert.equal(s.body.collectionKey, null);
	assert.equal(person(w).source, `groups/${OWN}`);
	assert.equal(person(w).status, 'active');
	assert.equal(wl.readOpenZoteroFragment(new URL(wl.openZoteroLink('https://amybo.org', s.body.wake, null, s.body.groupId)).hash).to, `https://www.zotero.org/groups/${OWN}/group/library`);
});

test('group key: only the key owner\'s own private, members-only group with nobody else in it; refused at Check and at Start', async () => {
	const refused = async (meta, re, w = groupWorld(meta)) => {
		const c = await call(w, server.postCheck, { key: GROUP_READ_KEY });
		assert.equal(c.body.access.ok, false, `refused at Check: ${JSON.stringify(meta)}`);
		assert.match(c.body.access.problems.join(' '), re);
		assert.equal(c.body.collection, null, 'no preview of a refused group');
		const s = await call(w, server.postStart, { key: GROUP_READ_KEY });
		assert.equal(s.status, 400, `refused at Start too: ${JSON.stringify(meta)}`);
		assert.match(s.body.error, re);
		assert.equal(person(w), undefined, 'nothing stored');
	};
	await refused({ type: 'PublicOpen', libraryReading: 'all' }, /is public/);
	await refused({ type: 'PublicClosed', libraryReading: 'members' }, /is public/);
	await refused({ type: 'Private', libraryReading: 'all' }, /is public/);
	await refused({ owner: 99 }, /not your own group/);
	await refused({ members: [U, 99, 100] }, /2 other people are in/);
	await refused({ admins: [99] }, /1 other person is in/);
	// The AMYBO account in it is fine, but only once it is known to be the AMYBO account (the cron's look records it).
	await refused({ members: [AMYBO_UID] }, /1 other person is in/);
	const w = groupWorld({ members: [AMYBO_UID] });
	w.DB.raw.prepare("INSERT INTO zotero_meta (name, value) VALUES ('amybo_uid', ?)").run(String(AMYBO_UID));
	assert.equal((await call(w, server.postCheck, { key: GROUP_READ_KEY })).body.access.ok, true);
	// Fails closed: the group's settings cannot be read.
	const down = groupWorld();
	const f = down.z.fetch;
	down.z.fetch = (url, init) => (String(url).endsWith(`/groups/${OWN}`) ? Promise.resolve(new Response('busy', { status: 503 })) : f(url, init));
	await refused({}, /cannot check that it is private/, down);
});

test('group key: Default Group Permissions with no library access gets its own message', () => {
	const k = core.classifyKey({ userID: 5, access: { groups: { all: { library: false, write: false } } } }, G);
	assert.equal(k.ok, false);
	assert.match(k.problems.join(), /cannot read any group: Default Group Permissions gives no library access/);
	assert.ok(!/cannot read anything/.test(k.problems.join()));
});

test('group source: every paper synced, folders matched (Incoming for no match), linked back in the group-item form; a 304 costs one request', async () => {
	const w = groupWorld();
	ownPaper(w, 'OPAPER01', []);
	ownPaper(w, 'OPAPER02', ['OYEAST01']);
	ownPaper(w, 'OPAPER03', ['OZZTEST1']);
	w.own.put('ONOTE001', { itemType: 'note', parentItem: 'OPAPER02', note: '<p>Group notes.</p>', tags: [], collections: [], relations: {} });
	w.own.put('OPDF0001', { itemType: 'attachment', parentItem: 'OPAPER02', linkMode: 'imported_file', title: 'PDF', contentType: 'application/pdf', filename: 'p.pdf', tags: [], relations: {} });
	await call(w, server.postStart, { key: GROUP_READ_KEY });
	const r = (await run(w)).people[0];
	assert.deepEqual(r.created.map((c) => c.key).sort(), ['OPAPER01', 'OPAPER02', 'OPAPER03']);
	assert.deepEqual(groupCopyOf(w, 'OPAPER01').data.collections, [], 'top level of the group: unfiled, as AMYBO closed itself');
	assert.deepEqual(groupCopyOf(w, 'OPAPER02').data.collections, ['GYEAST01'], 'Fermentation › Yeasts = Fermentation › Yeast');
	const incoming = [...w.z.group.collections.values()].find((c) => c.data.name === 'Incoming closed access');
	assert.deepEqual(groupCopyOf(w, 'OPAPER03').data.collections, [incoming.key]);
	assert.deepEqual(r.unmatched, ['zz sync test']);
	assert.deepEqual(core.relationList(groupCopyOf(w, 'OPAPER02').data.relations), [`http://zotero.org/groups/${OWN}/items/OPAPER02`]);
	assert.ok(groupCopyOf(w, 'OPAPER02').data.tags.some((t) => t.tag === 'Closed Access'));
	const notes = [...w.z.group.objects.values()].filter((o) => o.data.parentItem === groupCopyOf(w, 'OPAPER02').key);
	assert.equal(notes.length, 1, 'the note, never the PDF');
	assert.deepEqual(core.relationList(notes[0].data.relations), [`http://zotero.org/groups/${OWN}/items/ONOTE001`]);
	assert.ok(!w.z.calls.some((c) => c.path.startsWith(`/users/${U}/`)), 'the personal library is never asked for');
	// Nothing changed: one request for the person.
	w.z.calls.length = 0;
	due(w);
	const quiet = await run(w);
	assert.equal(w.z.calls.filter((c) => c.path.startsWith(`/groups/${OWN}/`)).length, 1);
	assert.equal(quiet.people[0].created.length + quiet.people[0].updated.length, 0);
	// A paper moved into Fermentation: that folder added; a paper deleted from the group: removed, its copy kept.
	w.own.edit('OPAPER01', { collections: ['OFERM001'] });
	w.own.remove('OPAPER03');
	due(w);
	const r3 = (await run(w)).people[0];
	assert.deepEqual(groupCopyOf(w, 'OPAPER01').data.collections, ['GFERM001']);
	assert.ok(r3.removed.some((x) => x.key === 'OPAPER03'));
	assert.ok(groupCopyOf(w, 'OPAPER03'), 'its group copy stays');
});

test('switching kinds: one sign-up per person; the old source\'s papers keep their copies, no longer updated', async () => {
	const w = groupWorld();
	w.z.keys[USER_KEY] = { userID: U, username: 'example', displayName: 'Example Member', access: READ_ONLY };
	w.z.user = new Library('user', U, FX.user, FX.userVersion);
	w.z.user.collections = new Map([[FX.collection.key, FX.collection]]);
	await call(w, server.postStart, { key: USER_KEY });
	await run(w);
	const before = w.DB.raw.prepare("SELECT COUNT(*) AS n FROM zotero_items WHERE state = 'synced'").get().n;
	assert.ok(before > 0);
	ownPaper(w, 'OPAPER09', []);
	await call(w, server.postStart, { key: GROUP_READ_KEY });
	assert.equal(person(w).source, `groups/${OWN}`);
	assert.equal(w.DB.raw.prepare("SELECT COUNT(*) AS n FROM zotero_items WHERE state = 'removed'").get().n, before);
	const r = (await run(w)).people[0];
	assert.deepEqual(r.created.map((c) => c.key), ['OPAPER09']);
});

// ---------- the no-key way: a private group with the AMYBO account added (10 Dec 2026) ----------

const AMYBO_UID = 2; // the AMYBO account (placeholder id); GROUP_KEY is its key
const OWNER = 8000001; // a member who owns a private group (placeholder id)

/** The AMYBO account in its own group and, by invitation, in members' groups. Groups: [id, meta]. */
function noKeyWorld(groups) {
	const w = groupWorld();
	w.z.keys[GROUP_KEY] = { userID: AMYBO_UID, username: 'amybo', access: { groups: { [G]: { library: true, write: true }, all: { library: true, write: false } } } };
	for (const [id, meta] of groups) {
		const lib = id === OWN ? w.own : new Library('group', id, [], 10);
		lib.meta = { name: `Closed papers ${id}`, owner: OWNER, type: 'Private', libraryReading: 'members', libraryEditing: 'members', fileEditing: 'none', members: [AMYBO_UID], ...meta };
		if (id !== OWN) w.z.libraries.push(lib);
		lib.collections ??= new Map();
	}
	w.env.ZOTERO_DISCOVER = 'true';
	w.env.ZOTERO_AMYBO_ACCOUNT = 'amybo';
	return w;
}
const rediscover = (w) => w.DB.raw.exec("DELETE FROM zotero_meta WHERE name = 'discovered_at'");
const personRow = (w, id) => w.DB.raw.prepare('SELECT * FROM zotero_people WHERE user_id = ?').get(id);

test('safety gate: only a private group whose files are off', () => {
	assert.equal(groupGate({ type: 'Private', libraryReading: 'members', fileEditing: 'none' }), null);
	assert.match(groupGate({ type: 'Private', libraryReading: 'members', fileEditing: 'members' }), /allows files/);
	assert.match(groupGate({ type: 'Private', libraryReading: 'members', fileEditing: 'admins' }), /allows files/);
	assert.match(groupGate({ type: 'PublicClosed', libraryReading: 'all', fileEditing: 'none' }), /is public/);
	assert.match(groupGate({ type: 'PublicOpen', libraryReading: 'all', fileEditing: 'members' }), /is public .* and allows files/);
	assert.match(groupGate({ type: 'Private', libraryReading: 'all', fileEditing: 'none' }), /is public/);
	assert.match(groupGate({}), /is public .* and allows files/, 'nothing known: refused');
	const ok = { type: 'Private', libraryReading: 'members', fileEditing: 'none', owner: 50 };
	assert.equal(groupGate({ ...ok, members: [AMYBO_UID], admins: [50] }, AMYBO_UID), null, 'the owner and the AMYBO account only');
	assert.match(groupGate({ ...ok, members: [AMYBO_UID, 51] }, AMYBO_UID), /has other members in it/);
	assert.match(groupGate({ ...ok, admins: [51] }, AMYBO_UID), /has other members in it/);
	assert.match(groupGate({ ...ok, members: [AMYBO_UID] }), /has other members in it/, 'the AMYBO account not known: refused');
});

test('no key: a group the AMYBO account is added to is found within the hour and synced, folders and all; the owner is the person', async () => {
	const w = noKeyWorld([[OWN, {}]]);
	ownPaper(w, 'OPAPER01', ['OYEAST01']);
	ownPaper(w, 'OPAPER02', []);
	const r = await run(w);
	assert.deepEqual(r.discovered.added, [OWN]);
	const row = personRow(w, -OWN);
	assert.deepEqual([row.via, row.source, row.owner_id, row.status, row.key_enc], ['amybo', `groups/${OWN}`, OWNER, 'active', null]);
	assert.deepEqual(r.people[0].created.map((c) => c.key).sort(), ['OPAPER01', 'OPAPER02']);
	assert.deepEqual(groupCopyOf(w, 'OPAPER01').data.collections, ['GYEAST01']);
	assert.deepEqual(core.relationList(groupCopyOf(w, 'OPAPER01').data.relations), [`http://zotero.org/groups/${OWN}/items/OPAPER01`]);
	assert.match(outbox(w).find((m) => /groups shared/.test(m.subject)).text_body, /Now syncing "Closed papers 7000001" \(group 7000001, owner 8000001\)/);
	// Within the hour: not looked for again; a 304 for the group costs one request.
	w.z.calls.length = 0;
	due(w);
	const quiet = await run(w);
	assert.equal(quiet.discovered, undefined);
	assert.ok(!w.z.calls.some((c) => /\/groups$/.test(c.path)));
	assert.equal(w.z.calls.filter((c) => c.path.startsWith(`/groups/${OWN}/`)).length, 1);
	// A new paper: synced on the same adaptive schedule.
	ownPaper(w, 'OPAPER03', []);
	due(w);
	assert.deepEqual((await run(w)).people[0].created.map((c) => c.key), ['OPAPER03']);
});

test('no key: groups that allow files or are public are not synced; the admin is told once each, and a fixed group starts', async () => {
	const w = noKeyWorld([[7000011, { fileEditing: 'members' }], [7000012, { type: 'PublicClosed', libraryReading: 'all' }], [7000013, { fileEditing: 'admins' }]]);
	const r = await run(w);
	assert.deepEqual(r.discovered.refused.map((g) => g.id), [7000011, 7000012, 7000013]);
	assert.deepEqual(r.discovered.syncing, []);
	assert.equal(w.DB.raw.prepare("SELECT COUNT(*) AS n FROM zotero_people WHERE via = 'amybo'").get().n, 0, 'nothing to sync');
	const mail = outbox(w).filter((m) => /groups shared/.test(m.subject));
	assert.equal(mail.length, 1);
	assert.match(mail[0].text_body, /group 7000011.*allows files/);
	assert.match(mail[0].text_body, /group 7000012.*is public/);
	rediscover(w);
	await run(w);
	assert.equal(outbox(w).filter((m) => /groups shared/.test(m.subject)).length, 1, 'told once');
	w.z.libraries.find((l) => l.id === 7000011).meta.fileEditing = 'none';
	rediscover(w);
	const r3 = await run(w);
	assert.deepEqual(r3.discovered.added, [7000011]);
	assert.equal(personRow(w, -7000011).status, 'active');
	// Files switched back on later: it stops (refused), and the admin is told.
	w.z.libraries.find((l) => l.id === 7000011).meta.fileEditing = 'members';
	rediscover(w);
	await run(w);
	assert.equal(personRow(w, -7000011).status, 'refused');
	assert.equal(outbox(w).filter((m) => /groups shared/.test(m.subject)).length, 3);
});

const knowAmybo = (w) => w.DB.raw.prepare("INSERT OR REPLACE INTO zotero_meta (name, value) VALUES ('amybo_uid', ?)").run(String(AMYBO_UID));

test('no key: a group its owner also shares with a key is synced once, by the key', async () => {
	// The owner's own group, the AMYBO account in it, and a key of theirs too.
	const w = noKeyWorld([[OWN, { owner: U }]]);
	ownPaper(w, 'OPAPER01', []);
	knowAmybo(w);
	assert.equal((await call(w, server.postStart, { key: GROUP_READ_KEY })).body.ok, true);
	const r = await run(w);
	assert.deepEqual(r.discovered.syncing, [], 'covered by the key');
	assert.equal(personRow(w, -OWN), undefined, 'no second person for it');
	assert.equal(r.people.length, 1);
	assert.equal(r.people[0].userId, U);
	// The other order: shared the no-key way first, then a key: the key takes over; still one copy.
	const w2 = noKeyWorld([[OWN, { owner: U }]]);
	ownPaper(w2, 'OPAPER01', []);
	await run(w2);
	assert.equal(personRow(w2, -OWN).status, 'active');
	assert.equal((await call(w2, server.postStart, { key: GROUP_READ_KEY })).body.ok, true, 'the AMYBO account, recorded by the look, may be in the group');
	assert.equal(personRow(w2, -OWN).status, 'covered');
	due(w2);
	const r2 = await run(w2);
	assert.equal(r2.people.length, 1);
	assert.equal(groupTops(w2).filter((o) => o.data.title === 'Group paper OPAPER01').length, 1, 'linked, not copied again');
});

test('no key: Stop (or a revoked key) on the owner\'s keyed sign-up stops the no-key row too, and the hourly look does not restart it', async () => {
	const w = noKeyWorld([[OWN, { owner: U }]]);
	ownPaper(w, 'OPAPER01', []);
	await run(w);
	const s = await call(w, server.postStart, { key: GROUP_READ_KEY });
	assert.equal(personRow(w, -OWN).status, 'covered');
	await call(w, server.postStop, { token: s.body.token });
	assert.equal(personRow(w, -OWN).status, 'stopped');
	ownPaper(w, 'OPAPER02', []);
	rediscover(w);
	due(w);
	w.z.calls.length = 0;
	const r = await run(w);
	assert.deepEqual(r.discovered.added, [], 'not started again');
	assert.equal(personRow(w, -OWN).status, 'stopped');
	assert.ok(!r.people.length, 'nobody synced');
	assert.ok(!w.z.calls.some((c) => c.path.startsWith(`/groups/${OWN}/items`)), 'the group is not read');
	// Taken out and added back: starts again.
	w.own.meta.members = [];
	rediscover(w);
	assert.deepEqual((await run(w)).discovered.left, [OWN]);
	assert.equal(personRow(w, -OWN).status, 'left');
	w.own.meta.members = [AMYBO_UID];
	rediscover(w);
	const back = await run(w);
	assert.deepEqual(back.discovered.added, [OWN]);
	assert.ok(back.people.find((p) => p.userId === -OWN).created.some((c) => c.key === 'OPAPER02'));
	// The owner signs up again with a key: covered (synced by the key); then the key is revoked: stopped again.
	await call(w, server.postStart, { key: GROUP_READ_KEY });
	assert.equal(personRow(w, -OWN).status, 'covered');
	w.z.revoked.add(GROUP_READ_KEY);
	due(w);
	assert.equal((await run(w)).people.find((p) => p.userId === U).status, 'revoked');
	assert.equal(personRow(w, -OWN).status, 'stopped');
	rediscover(w);
	await run(w);
	assert.equal(personRow(w, -OWN).status, 'stopped', 'still stopped after the next look');
});

test('no key: an admin "blocked" group is never started again, whatever happens to it', async () => {
	const w = noKeyWorld([[OWN, {}]]);
	ownPaper(w, 'OPAPER01', []);
	await run(w);
	w.DB.raw.prepare("UPDATE zotero_people SET status = 'blocked' WHERE user_id = ?").run(-OWN);
	for (const members of [[AMYBO_UID], [], [AMYBO_UID]]) {
		w.own.meta.members = members;
		rediscover(w);
		due(w);
		const r = await run(w);
		assert.equal(personRow(w, -OWN).status, 'blocked', `members ${JSON.stringify(members)}`);
		assert.deepEqual([r.discovered.added, r.discovered.left], [[], []]);
		assert.ok(!r.people.length);
	}
	// Nor does the owner's key sign-up for the same group mark it covered.
	w.own.meta.owner = U;
	knowAmybo(w);
	assert.equal((await call(w, server.postStart, { key: GROUP_READ_KEY })).body.ok, true);
	rediscover(w);
	await run(w);
	assert.equal(personRow(w, -OWN).status, 'blocked');
});

test('no key: a group with anyone else in it is refused (admin told once); the AMYBO account itself is fine', async () => {
	const w = noKeyWorld([[7000031, { members: [AMYBO_UID, 8000002] }], [7000032, { members: [AMYBO_UID], admins: [OWNER] }]]);
	const r = await run(w);
	assert.deepEqual(r.discovered.refused.map((g) => [g.id, g.why]), [[7000031, 'has other members in it (only the owner and the AMYBO account may be in it)']]);
	assert.deepEqual(r.discovered.added, [7000032]);
	assert.match(outbox(w).find((m) => /groups shared/.test(m.subject)).text_body, /group 7000031.*has other members in it/);
});

test('no key: the gate is checked again before each sync, once a run, from the look\'s own list when it has just run', async () => {
	const w = noKeyWorld([[OWN, {}]]);
	ownPaper(w, 'OPAPER01', []);
	await run(w);
	assert.ok(!w.z.calls.some((c) => c.path === `/groups/${OWN}`), 'the look\'s list was used: no extra request');
	// Between looks: the owner adds someone and switches files on.
	w.own.meta.members = [AMYBO_UID, 8000002];
	ownPaper(w, 'OPAPER02', []);
	w.z.calls.length = 0;
	due(w);
	const r = await run(w);
	assert.equal(w.z.calls.filter((c) => c.path === `/groups/${OWN}`).length, 1, 'one read of the group');
	assert.equal(r.people[0].status, 'refused');
	assert.equal(personRow(w, -OWN).status, 'refused');
	assert.ok(!w.z.calls.some((c) => c.method === 'GET' && c.path.startsWith(`/groups/${OWN}/items`)), 'nothing read from it');
	assert.ok(!groupTops(w).some((o) => o.data.title === 'Group paper OPAPER02'));
	const told = () => outbox(w).filter((m) => /No longer synced: .*group 7000001.*has other members/.test(m.text_body)).length;
	assert.equal(told(), 1);
	// The next look agrees, and does not tell the admin again; fixed, it starts again.
	rediscover(w);
	await run(w);
	assert.equal(told(), 1, 'told once');
	assert.equal(outbox(w).filter((m) => /has other members/.test(m.text_body)).length, 1);
	w.own.meta.members = [AMYBO_UID];
	rediscover(w);
	const r3 = await run(w);
	assert.deepEqual(r3.discovered.added, [OWN]);
	assert.ok(r3.people.find((p) => p.userId === -OWN).created.some((c) => c.key === 'OPAPER02'));
});

test('no key: a 403 while reading a paper\'s notes means the account was taken out: left at once, not a paper failure', async () => {
	const w = noKeyWorld([[OWN, {}]]);
	ownPaper(w, 'OPAPER01', []);
	await run(w);
	w.own.put('OPAPER02', { itemType: 'journalArticle', title: 'Group paper OPAPER02', DOI: '10.9999/opaper02', date: '2026', creators: [], tags: [], collections: [], relations: {} });
	w.own.put('ONOTE002', { itemType: 'note', parentItem: 'OPAPER02', note: '<p>n</p>', tags: [], collections: [], relations: {} });
	const f = w.z.fetch;
	w.z.fetch = (url, init) => (String(url).includes('/children') ? Promise.resolve(new Response('Forbidden', { status: 403 })) : f(url, init));
	due(w);
	const r = (await run(w)).people[0];
	assert.equal(r.status, 'left');
	assert.deepEqual(r.errors, []);
	const row = personRow(w, -OWN);
	assert.equal(row.status, 'left');
	assert.equal(row.failures ?? null, null, 'no try counted against the paper');
});

test('no key: off unless ZOTERO_AMYBO_ACCOUNT names the group key\'s account', async () => {
	// Not set: never looked for, and a group found earlier is not synced.
	const w = noKeyWorld([[OWN, {}]]);
	ownPaper(w, 'OPAPER01', []);
	await run(w);
	assert.equal(personRow(w, -OWN).status, 'active');
	w.env.ZOTERO_AMYBO_ACCOUNT = '';
	ownPaper(w, 'OPAPER02', []);
	rediscover(w);
	due(w);
	w.z.calls.length = 0;
	const off = await run(w);
	assert.equal(off.discovered, undefined);
	assert.ok(!w.z.calls.some((c) => c.path === '/keys/current' || c.path.startsWith(`/groups/${OWN}`)), 'nothing asked');
	// Set, but to another account's name: the look stops, no-key groups stop syncing, the admin is told once.
	w.env.ZOTERO_AMYBO_ACCOUNT = 'someone-else';
	const wrong = await run(w);
	assert.equal(wrong.discovered, undefined);
	assert.ok(!wrong.people.some((p) => p.userId === -OWN), 'not synced while the names differ');
	assert.equal(w.DB.raw.prepare("SELECT value FROM zotero_meta WHERE name = 'amybo_uid'").get().value, '');
	rediscover(w);
	await run(w);
	assert.equal(outbox(w).filter((m) => /no-key way is off/.test(m.subject)).length, 1, 'told once');
	// The right name (any case): back on.
	w.env.ZOTERO_AMYBO_ACCOUNT = 'AMYBO';
	rediscover(w);
	due(w);
	const on = await run(w);
	assert.ok(on.people.find((p) => p.userId === -OWN).created.some((c) => c.key === 'OPAPER02'));
});

test('no key: taken out of the group, or the group deleted: it drops out; its copies stay', async () => {
	const w = noKeyWorld([[OWN, {}], [7000021, {}]]);
	ownPaper(w, 'OPAPER01', []);
	await run(w);
	const copy = groupCopyOf(w, 'OPAPER01');
	// The owner removes the AMYBO account: the next check of the group finds out at once.
	w.own.meta.members = [];
	ownPaper(w, 'OPAPER02', []);
	due(w);
	const r = await run(w);
	assert.equal(r.people.find((p) => p.userId === -OWN).status, 'left');
	assert.equal(personRow(w, -OWN).status, 'left');
	assert.ok(w.z.group.objects.has(copy.key), 'the copy stays');
	// The other group is deleted: dropped at the next look.
	w.z.libraries = w.z.libraries.filter((l) => l.id !== 7000021);
	rediscover(w);
	const r2 = await run(w);
	assert.deepEqual(r2.discovered.left, [7000021]);
	assert.equal(personRow(w, -7000021).status, 'left');
	// Added back: synced again.
	w.own.meta.members = [AMYBO_UID];
	rediscover(w);
	const r3 = await run(w);
	assert.deepEqual(r3.discovered.added, [OWN]);
	assert.ok(r3.people.find((p) => p.userId === -OWN).created.some((c) => c.key === 'OPAPER02'));
});

test('a group-item URI is looked up without LIKE (D1 refuses LIKE patterns over 50 bytes; found live)', async () => {
	const w = groupWorld();
	ownPaper(w, 'OPAPER01', []);
	await call(w, server.postStart, { key: GROUP_READ_KEY });
	const sql = [];
	const prepare = w.DB.prepare;
	w.DB.prepare = (q) => (sql.push(q), prepare(q));
	await run(w);
	assert.ok(sql.some((q) => /instr\(same_as, \?\)/.test(q)), 'looked up by its sameAs');
	assert.ok(!sql.some((q) => /same_as LIKE/.test(q)));
	assert.ok(`"http://zotero.org/groups/${OWN}/items/OPAPER01"`.length + 2 > 50, 'longer than D1 allows a LIKE pattern');
});

// ---------- the no-key way: a note in a refused group tells its owner what to change (10 Dec 2026) ----------

/** The AMYBO account's key may write to the groups it is in (Default Group Permissions Read/Write). */
const canWrite = (w) => (w.z.keys[GROUP_KEY].access.groups.all.write = true);
/** What the AMYBO account made in a library. */
const amyboMade = (lib) => [...lib.objects.values()].filter((o) => o.createdBy === AMYBO_UID);
const noteCopies = (w) => [...w.z.group.objects.values()].filter((o) => /AMYBO can.t sync|made by the AMYBO account/.test(o.data.note ?? ''));
const notesMeta = (w) => JSON.parse(w.DB.raw.prepare("SELECT value FROM zotero_meta WHERE name = 'nokey_notes'").get()?.value ?? '{}');

test('no key: the fix-it note: plain words and the group\'s own settings links', () => {
	const files = fixNoteHtml(OWN, ['files'], 'AMYBOsync');
	assert.match(files, /^<h1>AMYBO can’t sync this group yet<\/h1>/);
	assert.match(files, /needs one change first/);
	assert.match(files, /<a href="https:\/\/www\.zotero\.org\/groups\/7000001\/settings\/library">Library Settings<\/a>, set File Editing to “No group file storage”/);
	assert.match(files, /disappear by itself within the hour/);
	assert.doesNotMatch(files, /settings\/members/);
	const all = fixNoteHtml(OWN, ['public', 'files', 'members'], 'AMYBOsync');
	assert.match(all, /a few changes first/);
	assert.match(all, /set Group Type to Private and Library Reading to Any group member/);
	assert.match(all, /<a href="https:\/\/www\.zotero\.org\/groups\/7000001\/settings\/members">Members Settings<\/a>, remove everyone except you and AMYBOsync\./);
	assert.equal((all.match(/<li>/g) ?? []).length, 3);
	assert.match(fixNoteHtml(OWN, ['members']), /except you and the AMYBO account/);
	assert.match(fixNoteHtml(OWN, ['members'], '<b>'), /except you and &lt;b&gt;/);
});

test('no key: a refused group gets one note; not written again while unchanged, updated when the reasons change, deleted once fixed before anything syncs', async () => {
	const w = noKeyWorld([[OWN, { fileEditing: 'members' }]]);
	canWrite(w);
	ownPaper(w, 'OPAPER01', []);
	const r = await run(w);
	assert.deepEqual(r.discovered.refused.map((g) => [g.id, g.noteError]), [[OWN, null]]);
	const [note] = amyboMade(w.own);
	assert.equal(amyboMade(w.own).length, 1);
	assert.equal(note.data.itemType, 'note');
	assert.equal(note.data.parentItem, undefined, 'a standalone note at the top of the group');
	assert.match(note.data.note, /settings\/library">Library Settings<\/a>, set File Editing/);
	assert.ok(w.z.writes.some((x) => x.path === `/groups/${OWN}/items` && /^[0-9a-f]{32}$/.test(x.headers['zotero-write-token'])), 'with a write token');
	assert.match(outbox(w).find((m) => /groups shared/.test(m.subject)).text_body, /group 7000001.*allows files.*A note telling the owner how to fix it was left in their group\./);
	assert.deepEqual(Object.keys(notesMeta(w)), [String(OWN)]);
	// The next look, nothing changed: not written again.
	rediscover(w);
	w.z.calls.length = 0;
	await run(w);
	assert.ok(!w.z.calls.some((c) => c.method !== 'GET' && c.path.startsWith(`/groups/${OWN}/`)), 'no write');
	assert.equal(w.own.objects.get(note.key).version, note.version);
	// Someone else added as well: the same note, brought up to date at its version.
	w.own.meta.members = [AMYBO_UID, 8000002];
	rediscover(w);
	await run(w);
	assert.deepEqual(amyboMade(w.own).map((o) => o.key), [note.key], 'updated in place, not a second note');
	const updated = w.own.objects.get(note.key);
	assert.ok(updated.version > note.version);
	assert.match(updated.data.note, /settings\/members">Members Settings<\/a>, remove everyone except you and amybo\./);
	assert.match(updated.data.note, /File Editing/);
	const upd = w.z.writes.at(-1);
	assert.deepEqual([upd.body[0].key, upd.body[0].version], [note.key, note.version]);
	// Fixed: the note is deleted (at its version) before the group is read, and syncing starts.
	w.own.meta.fileEditing = 'none';
	w.own.meta.members = [AMYBO_UID];
	rediscover(w);
	w.z.calls.length = 0;
	const r4 = await run(w);
	assert.deepEqual(r4.discovered.added, [OWN]);
	assert.ok(!w.own.objects.has(note.key), 'the note is gone');
	const del = w.z.calls.findIndex((c) => c.method === 'DELETE' && c.path === `/groups/${OWN}/items/${note.key}`);
	assert.ok(del >= 0);
	assert.ok(del < w.z.calls.findIndex((c) => c.method === 'GET' && c.path.startsWith(`/groups/${OWN}/items`)), 'deleted before syncing starts');
	assert.deepEqual(r4.people.find((p) => p.userId === -OWN).created.map((c) => c.key), ['OPAPER01']);
	assert.deepEqual(noteCopies(w), [], 'never copied into the AMYBO group');
	assert.deepEqual(notesMeta(w), {});
});

test('no key: a group refused by the re-check before a sync gets the note too, and the admin hears it was left', async () => {
	const w = noKeyWorld([[OWN, {}]]);
	canWrite(w);
	ownPaper(w, 'OPAPER01', []);
	await run(w);
	w.own.meta.members = [AMYBO_UID, 8000002];
	ownPaper(w, 'OPAPER02', []);
	due(w);
	const r = await run(w);
	assert.equal(r.people[0].status, 'refused');
	const notes = amyboMade(w.own);
	assert.equal(notes.length, 1);
	assert.match(notes[0].data.note, /Members Settings/);
	assert.match(outbox(w).find((m) => /No longer synced/.test(m.text_body)).text_body, /has other members in it.*A note telling the owner how to fix it was left in their group\./);
	assert.deepEqual(noteCopies(w), []);
});

test('no key: nothing the AMYBO account made in a group is synced: known by who made it, or by the note\'s key', async () => {
	const w = noKeyWorld([[OWN, {}]]);
	canWrite(w);
	ownPaper(w, 'OPAPER01', []);
	// One the AMYBO account made (createdByUser), and the account's last note, whose delete keeps failing (known by key).
	w.own.put('AMYNOTE1', { itemType: 'note', note: '<p>made by the AMYBO account</p>', tags: [], collections: [], relations: {} }).createdBy = AMYBO_UID;
	const kept = w.own.put('AMYNOTE2', { itemType: 'note', note: '<h1>AMYBO can’t sync this group yet</h1>', tags: [], collections: [], relations: {} });
	w.DB.raw.prepare("INSERT INTO zotero_meta (name, value) VALUES ('nokey_notes', ?)").run(JSON.stringify({ [OWN]: { why: 'files', key: 'AMYNOTE2', version: kept.version } }));
	const f = w.z.fetch;
	w.z.fetch = (url, init) => (init?.method === 'DELETE' ? Promise.resolve(new Response('Server error', { status: 500 })) : f(url, init));
	const r = await run(w);
	const p = r.people.find((x) => x.userId === -OWN);
	assert.deepEqual(p.created.map((c) => c.key), ['OPAPER01'], 'only the paper (first full look: keys only)');
	assert.deepEqual(p.errors, [], 'a note that could not be deleted is not an error of the run');
	assert.deepEqual(noteCopies(w), []);
	assert.equal(notesMeta(w)[OWN].key, 'AMYNOTE2', 'kept, tried again next time');
	// Changed later (the owner edits them; a new paper too): still never synced, by the since look either.
	w.own.edit('AMYNOTE1', { note: '<p>made by the AMYBO account, edited</p>' });
	w.own.edit('AMYNOTE2', { note: '<h1>AMYBO can’t sync this group yet</h1><p>edited</p>' });
	ownPaper(w, 'OPAPER02', []);
	due(w);
	const r2 = (await run(w)).people.find((x) => x.userId === -OWN);
	assert.deepEqual(r2.created.map((c) => c.key), ['OPAPER02']);
	assert.deepEqual(noteCopies(w), []);
	assert.equal(w.DB.raw.prepare("SELECT COUNT(*) AS n FROM zotero_items WHERE source_key LIKE 'AMYNOTE%'").get().n, 0);
	// The delete works again: the note goes.
	w.z.fetch = f;
	due(w);
	await run(w);
	assert.ok(!w.own.objects.has('AMYNOTE2'));
	assert.deepEqual(notesMeta(w), {});
});

test('no key: the note cannot be written (no write access, or Library Editing admins only): the admin email says so, the run carries on', async () => {
	// The AMYBO account's key is Read Only for groups (as now).
	const w = noKeyWorld([[OWN, { fileEditing: 'members' }], [7000041, {}]]);
	const r = await run(w);
	assert.match(r.discovered.refused[0].noteError, /write access/);
	assert.deepEqual(r.discovered.added, [7000041], 'the other group is still started');
	assert.equal(amyboMade(w.own).length, 0);
	const mail = () => outbox(w).filter((m) => /groups shared/.test(m.subject));
	assert.match(mail()[0].text_body, /group 7000001.*allows files.*could not be left in their group: Zotero refused the AMYBO account write access to it \(its key needs Default Group Permissions Read\/Write/);
	// Write allowed, but the group lets only admins edit: refused the same way; tried again hourly, the admin not told again.
	canWrite(w);
	w.own.meta.libraryEditing = 'admins';
	rediscover(w);
	w.z.calls.length = 0;
	await run(w);
	assert.equal(w.z.calls.filter((c) => c.method === 'POST' && c.path === `/groups/${OWN}/items`).length, 1, 'tried again');
	assert.equal(amyboMade(w.own).length, 0);
	assert.equal(mail().length, 1, 'told once');
	// Editing opened to members: the note is left at the next look, without a second email (the reasons are the same).
	w.own.meta.libraryEditing = 'members';
	rediscover(w);
	await run(w);
	assert.equal(amyboMade(w.own).length, 1);
	assert.equal(mail().length, 1);
});

// ---------- highlight text kept short (review 14) ----------

const hlAnn = (k, i, text, type = 'highlight') => ({ key: k, data: { itemType: 'annotation', annotationType: type, annotationText: text, annotationComment: `c${i}`, annotationPageLabel: String(i), annotationSortIndex: String(i).padStart(5, '0') } });
const quotes = (html) => [...html.matchAll(/“([^”]*)”/g)].map((m) => m[1].replace(/ …$/, ''));
const nWords = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

test('highlight text: exactly 50 words is kept whole; 51 is cut to 50', () => {
	const out = { capped: true };
	const whole = core.annotationsNote([hlAnn('A', 1, nWords(50))], 'Alex', out);
	assert.equal(out.capped, false);
	assert.deepEqual(quotes(whole), [nWords(50)]);
	assert.doesNotMatch(whole, /…/);
	const more = core.annotationsNote([hlAnn('A', 1, nWords(51))], 'Alex', out);
	assert.equal(out.capped, true);
	assert.deepEqual(quotes(more), [nWords(50)]);
	assert.match(more, /w49 …”/);
});

test('highlight text with no spaces (CJK, a PDF that lost its spaces) is kept short by length too', () => {
	const out = { capped: false };
	const cjk = '蛋白质'.repeat(400);
	const html = core.annotationsNote([hlAnn('A', 1, cjk)], 'Alex', out);
	assert.equal(out.capped, true);
	assert.equal(Array.from(quotes(html)[0]).length, core.QUOTE_CHARS_EACH);
	const lost = core.annotationsNote([hlAnn('A', 1, 'x'.repeat(5000))], 'Alex', out);
	assert.equal(quotes(lost)[0].length, core.QUOTE_CHARS_EACH);
	// Whole paper: many such highlights stop at the paper's length, the rest keep only comment and page.
	const many = core.annotationsNote(Array.from({ length: 12 }, (_, i) => hlAnn(`K${i}`, i, 'y'.repeat(1000))), 'Alex', out);
	assert.equal(quotes(many).reduce((a, q) => a + q.length, 0), core.QUOTE_CHARS_PAPER);
	assert.match(many, /\[Highlight \(p\. 11\)\]/);
	// Emoji and other characters outside the basic plane are never split in half.
	const emoji = core.annotationsNote([hlAnn('A', 1, '😀'.repeat(1000))], 'Alex', out);
	assert.equal(quotes(emoji)[0], '😀'.repeat(core.QUOTE_CHARS_EACH));
	// Normal text is not touched by the length rule.
	const normal = core.annotationsNote([hlAnn('A', 1, nWords(50))], 'Alex', out);
	assert.equal(out.capped, false);
	assert.ok(normal.includes(nWords(50)));
});

test('underlines are kept short like highlights', () => {
	const out = { capped: false };
	const html = core.annotationsNote([hlAnn('A', 1, nWords(80), 'underline'), hlAnn('B', 2, 'z'.repeat(900), 'underline')], 'Alex', out);
	assert.equal(out.capped, true);
	const [a, b] = quotes(html);
	assert.equal(a.split(' ').length, core.QUOTE_WORDS_EACH);
	assert.equal(b.length, core.QUOTE_CHARS_EACH);
});

test('several PDFs on one paper share one budget, in reading order across them', () => {
	const pdf = (n) => (a) => ({ ...a, data: { ...a.data, parentItem: `PDF${n}` } });
	const first = Array.from({ length: 4 }, (_, i) => pdf(1)(hlAnn(`A${i}`, i, nWords(80))));
	const second = Array.from({ length: 4 }, (_, i) => pdf(2)(hlAnn(`B${i}`, i, nWords(80))));
	const out = { capped: false };
	const html = core.annotationsNote([...second, ...first], 'Alex', out);
	assert.equal(out.capped, true);
	assert.equal(quotes(html).reduce((a, q) => a + q.split(' ').length, 0), core.QUOTE_WORDS_PAPER, 'both PDFs together, not 300 each');
	assert.equal((html.match(/<blockquote>/g) ?? []).length, 6, 'the first six highlights (50 words each) fill it');
	assert.equal((html.match(/\[Highlight/g) ?? []).length, 2);
});

/** The paper from addPaper with a second PDF; eight long highlights between the two. */
function addTwoPdfs(w) {
	addPaper(w);
	w.z.user.put('NEWPDF02', { itemType: 'attachment', parentItem: 'NEWPAPR1', linkMode: 'imported_file', title: 'Supplement', contentType: 'application/pdf', filename: 's.pdf', md5: 'def', mtime: 1, tags: [], relations: {} });
	for (let i = 0; i < 4; i++) {
		w.z.user.put(`LONGA00${i}`, { itemType: 'annotation', parentItem: 'NEWPDF01', annotationType: 'highlight', annotationText: nWords(80), annotationComment: `main ${i}`, annotationPageLabel: String(10 + i), annotationSortIndex: `0001${i}`, tags: [] });
		w.z.user.put(`LONGB00${i}`, { itemType: 'annotation', parentItem: 'NEWPDF02', annotationType: 'highlight', annotationText: nWords(80), annotationComment: `supp ${i}`, annotationPageLabel: String(20 + i), annotationSortIndex: `0002${i}`, tags: [] });
	}
}
const highlightsOf = (w, key = 'NEWPAPR1') => w.z.group.children(itemRow(w, key).group_key).find((k) => k.data.note.includes('Highlights and comments'));
const shortenedMail = (w) => outbox(w).filter((m) => /highlights shortened/.test(m.subject));

test('a paper with highlights over several PDFs: one note, kept short; the admin told once, in plain words', async () => {
	const w = world();
	await signUp(w);
	addTwoPdfs(w);
	await run(w);
	const total = quotes(highlightsOf(w).data.note).reduce((a, q) => a + q.split(' ').length, 0);
	assert.ok(total <= core.QUOTE_WORDS_PAPER);
	assert.match(highlightsOf(w).data.note, /main 3/);
	assert.match(highlightsOf(w).data.note, /supp 3/, 'comments from both PDFs are kept in full');
	assert.equal(itemRow(w, 'NEWPAPR1').capped, 1);
	assert.equal(shortenedMail(w).length, 1);
	const body = shortenedMail(w)[0].text_body;
	assert.match(body, /Paper: Hydrogen-oxidising/);
	assert.match(body, /highlight text on this paper was shortened/);
	assert.doesNotMatch(body, /copyright|limit|\d+ words|\b300\b|\b50\b/i);
	// A later change to the same paper (even to its highlights): no second email.
	w.z.user.edit('LONGA000', { annotationComment: 'edited comment' });
	due(w);
	await run(w);
	assert.match(highlightsOf(w).data.note, /edited comment/);
	assert.equal(shortenedMail(w).length, 1, 'once a paper');
});

test('deploy: papers that already have a highlights note are checked once more, so older notes are shortened too', async () => {
	const w = world();
	await signUp(w);
	addTwoPdfs(w);
	await run(w);
	const note = highlightsOf(w);
	// How it was before this change: a longer note, no flag.
	const longText = Array.from({ length: 6 }, (_, i) => `<blockquote><p>“${nWords(80)}” (p. ${i})</p></blockquote>`).join('');
	w.z.group.edit(note.key, { note: `<div data-schema-version="9"><h1>Highlights and comments</h1>${longText}</div>` });
	w.DB.raw.exec('UPDATE zotero_items SET capped = NULL');
	const mail = shortenedMail(w).length;
	const sql = readFileSync(new URL('0023_zotero_highlights_once.sql', MIGRATIONS), 'utf8');
	w.DB.raw.exec(sql.slice(sql.indexOf('UPDATE zotero_people')));
	assert.deepEqual(JSON.parse(person(w).pending), ['NEWPAPR1']);
	assert.equal(person(w).next_due, 0);
	// Nothing else changed in Zotero, and it is not time yet: the next run still works through them.
	w.z.calls.length = 0;
	await run(w);
	const total = quotes(highlightsOf(w).data.note).reduce((a, q) => a + q.split(' ').length, 0);
	assert.ok(total <= core.QUOTE_WORDS_PAPER, 'shortened again');
	assert.equal(person(w).pending, null);
	assert.equal(shortenedMail(w).length, mail + 1);
	assert.equal(itemRow(w, 'NEWPAPR1').capped, 1);
	// Applying it again changes nothing: no paper left to mark without a highlights note, and none re-marked by mistake.
	w.DB.raw.exec('DELETE FROM zotero_items');
	w.DB.raw.exec(sql.slice(sql.indexOf('UPDATE zotero_people')));
	assert.equal(person(w).pending, null);
});

test('every highlight and comment gone from a paper: the highlights note this sync made goes too', async () => {
	const w = world();
	await signUp(w);
	addPaper(w);
	await run(w);
	const key = itemRow(w, 'NEWPAPR1').annot_note;
	assert.ok(w.z.group.objects.has(key));
	w.z.user.edit('NEWANN01', { deleted: true });
	w.z.user.edit('NEWANN02', { deleted: true });
	due(w);
	await run(w);
	assert.ok(!w.z.group.objects.has(key), 'deleted in the group');
	assert.equal(itemRow(w, 'NEWPAPR1').annot_note, null);
	assert.ok(w.z.group.children(itemRow(w, 'NEWPAPR1').group_key).every((k) => !k.data.note.includes('Highlights and comments')));
	// A new highlight later makes a new note.
	w.z.user.put('NEWANN09', { itemType: 'annotation', parentItem: 'NEWPDF01', annotationType: 'highlight', annotationText: 'back again', annotationPageLabel: '1', annotationSortIndex: '00001', tags: [] });
	due(w);
	await run(w);
	assert.match(highlightsOf(w).data.note, /back again/);
});

// ---------- a group source is its owner's papers (review 14) ----------

test('group source: papers, notes and highlights another member of the group made are not synced', async () => {
	const w = groupWorld();
	const by = (key, id) => (w.own.objects.get(key).createdBy = id);
	const OTHER = 8000009;
	ownPaper(w, 'OPAPER01', []);
	ownPaper(w, 'OPAPER02', []);
	w.own.put('ONOTE001', { itemType: 'note', parentItem: 'OPAPER01', note: '<p>Owner notes.</p>', tags: [], collections: [], relations: {} });
	w.own.put('ONOTE002', { itemType: 'note', parentItem: 'OPAPER01', note: '<p>Member notes.</p>', tags: [], collections: [], relations: {} });
	w.own.put('OPDF0001', { itemType: 'attachment', parentItem: 'OPAPER01', linkMode: 'imported_file', title: 'PDF', contentType: 'application/pdf', filename: 'p.pdf', tags: [], relations: {} });
	w.own.put('OANN0001', { itemType: 'annotation', parentItem: 'OPDF0001', annotationType: 'highlight', annotationText: 'owner highlight', annotationPageLabel: '1', annotationSortIndex: '00001', tags: [] });
	w.own.put('OANN0002', { itemType: 'annotation', parentItem: 'OPDF0001', annotationType: 'highlight', annotationText: 'member highlight', annotationPageLabel: '2', annotationSortIndex: '00002', tags: [] });
	for (const k of ['OPAPER01', 'ONOTE001', 'OPDF0001', 'OANN0001']) by(k, U);
	for (const k of ['OPAPER02', 'ONOTE002', 'OANN0002']) by(k, OTHER);
	await call(w, server.postStart, { key: GROUP_READ_KEY });
	const r = (await run(w)).people[0];
	assert.deepEqual(r.created.map((c) => c.key), ['OPAPER01'], 'the first full look');
	const kids = w.z.group.children(groupCopyOf(w, 'OPAPER01').key);
	assert.ok(kids.some((k) => k.data.note.includes('Owner notes')));
	assert.ok(!kids.some((k) => k.data.note.includes('Member notes')));
	const hl = kids.find((k) => k.data.note.includes('Highlights and comments'));
	assert.match(hl.data.note, /owner highlight/);
	assert.doesNotMatch(hl.data.note, /member highlight/);
	assert.equal(w.DB.raw.prepare("SELECT COUNT(*) AS n FROM zotero_items WHERE source_key = 'OPAPER02'").get().n, 0);
	// Later changes: another member's new paper, new note and new highlight are ignored as well; the owner's still follow.
	ownPaper(w, 'OPAPER03', []);
	by('OPAPER03', OTHER);
	w.own.put('ONOTE003', { itemType: 'note', parentItem: 'OPAPER01', note: '<p>More member notes.</p>', tags: [], collections: [], relations: {} });
	by('ONOTE003', OTHER);
	w.own.put('OANN0003', { itemType: 'annotation', parentItem: 'OPDF0001', annotationType: 'highlight', annotationText: 'another member highlight', annotationSortIndex: '00003', tags: [] });
	by('OANN0003', OTHER);
	w.own.edit('OPAPER01', { title: 'Group paper OPAPER01, revised' });
	due(w);
	const r2 = (await run(w)).people[0];
	assert.deepEqual(r2.created, []);
	assert.equal(r2.notesCreated, 0);
	assert.equal(r2.updated.length, 1, 'the owner\'s edit');
	assert.ok(!w.z.group.children(groupCopyOf(w, 'OPAPER01').key).some((k) => /Member notes|member highlight/i.test(k.data.note)));
	assert.equal(w.DB.raw.prepare("SELECT COUNT(*) AS n FROM zotero_items WHERE source_key = 'OPAPER03'").get().n, 0);
});

// ---------- the fix-it note: asked to wait, edited, deleted, binned (review 14) ----------

test('no key: out of request budget while leaving or removing a note is not recorded as a failure of the note', async () => {
	for (let budget = 1; budget <= 8; budget++) {
		const w = noKeyWorld([[OWN, { fileEditing: 'members' }]]);
		canWrite(w);
		await run(w, { budget });
		assert.ok(!JSON.stringify(notesMeta(w)).includes('budget'), `budget ${budget}`);
	}
	const w = noKeyWorld([[OWN, { fileEditing: 'members' }]]);
	canWrite(w);
	await run(w);
	w.own.meta.fileEditing = 'none';
	for (let budget = 1; budget <= 8; budget++) {
		rediscover(w);
		await run(w, { budget });
		assert.ok(!w.DB.raw.prepare("SELECT 1 FROM zotero_log WHERE kind = 'note-remove-failed'").get(), `budget ${budget}`);
	}
});

test('no key: a note the owner edited is updated at its new version (412), and deleted at its new version once fixed', async () => {
	const w = noKeyWorld([[OWN, { fileEditing: 'members' }]]);
	canWrite(w);
	await run(w);
	const [note] = amyboMade(w.own);
	w.own.edit(note.key, { note: '<p>the owner added their own words</p>' });
	const edited = w.own.objects.get(note.key);
	w.own.meta.members = [AMYBO_UID, 8000002];
	rediscover(w);
	w.z.writes.length = 0;
	const r = await run(w);
	assert.equal(r.discovered.refused[0].noteError, null);
	assert.deepEqual(amyboMade(w.own).map((o) => o.key), [note.key], 'the same note, not a second');
	assert.match(w.own.objects.get(note.key).data.note, /Members Settings/);
	const posts = w.z.writes.filter((x) => x.method === 'POST');
	assert.deepEqual(posts.map((x) => x.body[0].version), [note.version, edited.version], 'tried at the old version, then at the new one');
	// Edited again, then the group is put right: the delete is refused once (412), then done at the new version.
	w.own.edit(note.key, { note: '<p>edited again</p>' });
	w.own.meta.fileEditing = 'none';
	w.own.meta.members = [AMYBO_UID];
	rediscover(w);
	w.z.calls.length = 0;
	await run(w);
	assert.ok(!w.own.objects.has(note.key), 'gone');
	assert.equal(w.z.calls.filter((c) => c.method === 'DELETE' && c.path === `/groups/${OWN}/items/${note.key}`).length, 2);
	assert.deepEqual(notesMeta(w), {});
});

test('no key: a note deleted in the group is left again, whether the reasons changed (404 on the update) or not', async () => {
	const w = noKeyWorld([[OWN, { fileEditing: 'members' }]]);
	canWrite(w);
	await run(w);
	const [first] = amyboMade(w.own);
	// Deleted, and the reasons change at the same time: the update finds nothing (404), so a new note is left.
	w.own.remove(first.key);
	w.own.meta.members = [AMYBO_UID, 8000002];
	rediscover(w);
	const r = await run(w);
	assert.equal(r.discovered.refused[0].noteError, null);
	const [second] = amyboMade(w.own);
	assert.notEqual(second.key, first.key);
	assert.match(second.data.note, /Members Settings/);
	assert.equal(notesMeta(w)[OWN].key, second.key);
	// Deleted with the reasons unchanged: put back at the next hourly look.
	w.own.remove(second.key);
	rediscover(w);
	await run(w);
	const [third] = amyboMade(w.own);
	assert.ok(third && third.key !== second.key);
	assert.equal(notesMeta(w)[OWN].key, third.key);
	// Binned: the same.
	w.own.edit(third.key, { deleted: true });
	rediscover(w);
	await run(w);
	const live = amyboMade(w.own).filter((o) => !o.data.deleted);
	assert.equal(live.length, 1);
	assert.notEqual(live[0].key, third.key);
	assert.equal(notesMeta(w)[OWN].key, live[0].key);
	// Still there: left alone (a read, no write).
	rediscover(w);
	w.z.calls.length = 0;
	await run(w);
	assert.ok(!w.z.calls.some((c) => c.method !== 'GET' && c.path.startsWith(`/groups/${OWN}/`)));
});

// ---------- members only, and who a no-key highlights note names (11 Dec 2026) ----------

test('members only: a key from someone outside the AMYBO group is refused at Check and Start, with the way to join', async () => {
	const w = world();
	w.z.group.meta = AMYBO_GROUP();
	w.z.group.meta.members = [];
	for (const fn of [server.postCheck, server.postStart]) {
		const r = await call(w, fn, { key: USER_KEY });
		assert.equal(r.status, 400);
		assert.match(r.body.error, /Only members of the AMYBO Zotero group/);
		assert.match(r.body.error, /https:\/\/www\.zotero\.org\/groups\/6719845/);
	}
	assert.equal(person(w), undefined, 'nothing stored');
	// An admin or the owner of the AMYBO group counts as a member too.
	w.z.group.meta.admins = [U];
	assert.equal((await call(w, server.postCheck, { key: USER_KEY })).body.ok, true);
	w.z.group.meta.admins = [];
	w.z.group.meta.owner = U;
	assert.equal((await call(w, server.postCheck, { key: USER_KEY })).body.ok, true);
});

test('members only: a no-key group whose owner is not in the AMYBO group is not synced, leaves no note, and the admin hears once', async () => {
	const OUTSIDER = 8000077;
	const w = noKeyWorld([[7000041, { owner: OUTSIDER }], [7000042, {}]]);
	w.z.libraries.find((l) => l.id === 7000041).put('XPAPER01', { itemType: 'journalArticle', title: 'Outsider paper', tags: [], collections: [], relations: {} });
	const r = await run(w);
	assert.deepEqual(r.discovered.outsiders.map((g) => g.id), [7000041]);
	assert.deepEqual(r.discovered.syncing, [7000042]);
	assert.equal(personRow(w, -7000041), undefined, 'no row, nothing synced');
	// The only read in it: one look at its items, for the owner's user name in the email.
	assert.deepEqual(w.z.calls.filter((c) => c.path.startsWith('/groups/7000041/items')).map((c) => c.path.split('?')[0]), ['/groups/7000041/items']);
	assert.ok(!w.z.calls.some((c) => c.method !== 'GET' && c.path.startsWith('/groups/7000041')), 'nothing written in it, no note');
	const mail = () => outbox(w).filter((m) => /not syncing .* \(owner not in the AMYBO group\)/.test(m.subject));
	assert.equal(mail().length, 1);
	assert.match(mail()[0].text_body, /group 7000041/);
	assert.match(mail()[0].text_body, /not a member of the AMYBO Zotero group/);
	rediscover(w);
	await run(w);
	rediscover(w);
	await run(w);
	assert.equal(mail().length, 1, 'told once, not every hour');
	// The owner joins the AMYBO group: picked up at the next look.
	w.z.group.meta.members.push(OUTSIDER);
	rediscover(w);
	const r2 = await run(w);
	assert.deepEqual(r2.discovered.added, [7000041]);
	assert.equal(personRow(w, -7000041).status, 'active');
	// Leaves it again: stops being synced, and the admin is told once more.
	w.z.group.meta.members = w.z.group.meta.members.filter((m) => m !== OUTSIDER);
	rediscover(w);
	await run(w);
	assert.equal(personRow(w, -7000041).status, 'refused');
	assert.equal(mail().length, 2);
});

const outsiderMail = (w) => outbox(w).filter((m) => /not syncing .* \(owner not in the AMYBO group\)/.test(m.subject));

const addOutsider = (w, id, owner, name, items = 1) => {
	const lib = Object.assign(new Library('group', id, [], 10), { collections: new Map(), meta: { name, owner, type: 'Private', libraryReading: 'members', libraryEditing: 'members', fileEditing: 'none', members: [AMYBO_UID] } });
	w.z.libraries.push(lib);
	for (let i = 0; i < items; i++) lib.put(`XPAPER0${i}`, { itemType: 'journalArticle', title: 'Outsider paper', tags: [], collections: [], relations: {} }).createdBy = owner;
	return lib;
};

test('outsider group: found within one 5-minute tick of the invitation, not the hour; one email with owner, links and a note to forward', async () => {
	const OUTSIDER = 8000077;
	const w = noKeyWorld([[7000042, {}]]);
	const t0 = Date.now();
	await run(w, { now: () => t0 });
	assert.equal(outsiderMail(w).length, 0);
	addOutsider(w, 7000041, OUTSIDER, 'Papers of a friend');
	// Five minutes later: the hourly look is far off, yet the new group is seen.
	const r = await run(w, { now: () => t0 + 5 * 60_000 });
	assert.deepEqual(r.discovered.outsiders.map((g) => g.id), [7000041]);
	const [m] = outsiderMail(w);
	assert.equal(outsiderMail(w).length, 1);
	assert.equal(m.subject, 'Zotero sync: not syncing Papers of a friend (owner not in the AMYBO group)');
	assert.match(m.text_body, /Papers of a friend" \(group 7000041\), https:\/\/www\.zotero\.org\/groups\/7000041/);
	assert.match(m.text_body, /Zotero user name user8000077, https:\/\/www\.zotero\.org\/user8000077/);
	assert.match(m.text_body, /Ready to forward:\n\nThank you/);
	assert.match(m.text_body, /AMYBO Zotero group[\s\S]*https:\/\/www\.zotero\.org\/groups\/6719845[\s\S]*within the hour[\s\S]*Nothing needs redoing/);
	// The next ticks: no second email, and a quiet tick costs one request (the group list).
	w.z.calls.length = 0;
	await run(w, { now: () => t0 + 10 * 60_000 });
	assert.equal(outsiderMail(w).length, 1);
	const paths = w.z.calls.map((c) => c.path.split('?')[0]);
	assert.equal(paths.filter((p) => p === `/users/${AMYBO_UID}/groups`).length, 1, 'the group list, once');
	assert.ok(!paths.includes('/keys/current') && !paths.includes('/groups/7000041/items'), 'no full look, no second read of the outsider');
});

test('outsider group: an empty group is found at once too; no user name is known, so the user number is given', async () => {
	const w = noKeyWorld([[7000042, {}]]);
	const t0 = Date.now();
	await run(w, { now: () => t0 });
	addOutsider(w, 7000041, 8000077, 'Nothing here yet', 0);
	await run(w, { now: () => t0 + 5 * 60_000 });
	const [m] = outsiderMail(w);
	assert.equal(outsiderMail(w).length, 1);
	assert.match(m.text_body, /user name is not known[^.]*user number is 8000077/);
	assert.doesNotMatch(m.text_body, /zotero\.org\/user8000077/);
	assert.match(m.text_body, /https:\/\/www\.zotero\.org\/groups\/6719845/);
});

test('outsider group: the user name comes from what the owner made, never from another member; running out of requests repeats the look, no email lost', async () => {
	const w = noKeyWorld([[7000042, {}]]);
	const t0 = Date.now();
	await run(w, { now: () => t0 });
	const lib = addOutsider(w, 7000041, 8000077, 'Mixed', 0);
	lib.put('XPAPER00', { itemType: 'journalArticle', title: 'By someone else', tags: [], collections: [], relations: {} }).createdBy = 8000099;
	// Too few requests to finish the look: nothing recorded, no email.
	await run(w, { now: () => t0 + 5 * 60_000, budget: 3 });
	assert.equal(outsiderMail(w).length, 0);
	await run(w, { now: () => t0 + 10 * 60_000 });
	const [m] = outsiderMail(w);
	assert.equal(outsiderMail(w).length, 1);
	assert.match(m.text_body, /user name is not known/);
	assert.doesNotMatch(m.text_body, /user8000099/);
});

/** A no-key group with one paper and one highlight, made by its owner; the note the sync writes for it. */
async function noKeyHighlights(w, gid = OWN) {
	const lib = gid === OWN ? w.own : w.z.libraries.find((l) => l.id === gid);
	lib.put('OPAPER01', { itemType: 'journalArticle', title: 'Paper', creators: [], tags: [], collections: [], relations: {} }).createdBy = OWNER;
	lib.put('OPDF0001', { itemType: 'attachment', parentItem: 'OPAPER01', linkMode: 'imported_file', title: 'PDF', contentType: 'application/pdf', filename: 'p.pdf', tags: [], relations: {} }).createdBy = OWNER;
	lib.put('OANN0001', { itemType: 'annotation', parentItem: 'OPDF0001', annotationType: 'highlight', annotationText: 'a highlight', annotationSortIndex: '00001', tags: [] }).createdBy = OWNER;
	await run(w);
	return w.z.group.children(groupCopyOf(w, 'OPAPER01').key).find((k) => /Highlights and comments/.test(k.data.note)).data.note;
}

test('no key: the highlights note names the owner by Zotero user name, never the group; none known, no name', async () => {
	// The owner's Zotero user name, even when they also gave a name.
	const a = noKeyWorld([[OWN, { name: 'Closed group of Jane' }]]);
	a.own.names = { [OWNER]: 'Jane Example' };
	const na = await noKeyHighlights(a);
	assert.match(na, /Copied automatically from user8000001's Zotero by amybo\.org/);
	assert.doesNotMatch(na, /Closed group of Jane|Jane Example/);
	assert.equal(personRow(a, -OWN).owner_name, 'user8000001');
	// No name given: still their user name.
	const b = noKeyWorld([[OWN, { name: 'Closed group of Jane' }]]);
	const nb = await noKeyHighlights(b);
	assert.match(nb, /Copied automatically from user8000001's Zotero by amybo\.org/);
	assert.equal(personRow(b, -OWN).owner_name, 'user8000001');
	// Neither: no name at all (and never the group's).
	const c = noKeyWorld([[OWN, { name: 'Closed group of Jane' }]]);
	c.own.put('OPAPER01', { itemType: 'journalArticle', title: 'Paper', creators: [], tags: [], collections: [], relations: {} });
	c.own.put('OPDF0001', { itemType: 'attachment', parentItem: 'OPAPER01', linkMode: 'imported_file', title: 'PDF', contentType: 'application/pdf', filename: 'p.pdf', tags: [], relations: {} });
	c.own.put('OANN0001', { itemType: 'annotation', parentItem: 'OPDF0001', annotationType: 'highlight', annotationText: 'a highlight', annotationSortIndex: '00001', tags: [] });
	await run(c);
	const nc = c.z.group.children(groupCopyOf(c, 'OPAPER01').key).find((k) => /Highlights and comments/.test(k.data.note)).data.note;
	assert.match(nc, /Copied automatically from Zotero by amybo\.org/);
	assert.doesNotMatch(nc, /Closed group of Jane|'s Zotero/);
	// Seen once, remembered: a later paper that does not carry the name still gets it.
	c.DB.raw.prepare('UPDATE zotero_people SET owner_name = ? WHERE user_id = ?').run('remembered', -OWN);
	c.own.put('OPAPER02', { itemType: 'journalArticle', title: 'Paper 2', creators: [], tags: [], collections: [], relations: {} });
	c.own.put('OPDF0002', { itemType: 'attachment', parentItem: 'OPAPER02', linkMode: 'imported_file', title: 'PDF', contentType: 'application/pdf', filename: 'q.pdf', tags: [], relations: {} });
	c.own.put('OANN0002', { itemType: 'annotation', parentItem: 'OPDF0002', annotationType: 'highlight', annotationText: 'second', annotationSortIndex: '00001', tags: [] });
	due(c);
	await run(c);
	const n2 = c.z.group.children(groupCopyOf(c, 'OPAPER02').key).find((k) => /Highlights and comments/.test(k.data.note)).data.note;
	assert.match(n2, /from remembered's Zotero/);
});

test('key sign-ups keep naming the person in the highlights note', async () => {
	const w = groupWorld();
	w.own.put('OPAPER01', { itemType: 'journalArticle', title: 'Paper', creators: [], tags: [], collections: [], relations: {} }).createdBy = U;
	w.own.put('OPDF0001', { itemType: 'attachment', parentItem: 'OPAPER01', linkMode: 'imported_file', title: 'PDF', contentType: 'application/pdf', filename: 'p.pdf', tags: [], relations: {} }).createdBy = U;
	w.own.put('OANN0001', { itemType: 'annotation', parentItem: 'OPDF0001', annotationType: 'highlight', annotationText: 'a highlight', annotationSortIndex: '00001', tags: [] }).createdBy = U;
	await call(w, server.postStart, { key: GROUP_READ_KEY });
	await run(w);
	const n = w.z.group.children(groupCopyOf(w, 'OPAPER01').key).find((k) => /Highlights and comments/.test(k.data.note)).data.note;
	assert.match(n, /from Example Member's Zotero/);
});
