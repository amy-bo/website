// DSP Lab (amybo.org/DSP/reports): the real src/dsp/ code against an in-memory SQLite stand-in for D1 with every
// migration applied, and a small stand-in for the bucket. People are chosen with the local-development cookie.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { d1 } from './helpers/d1.mjs';

register('./helpers/ts-resolve.mjs', import.meta.url);
const lab = await import('../src/dsp/lab-core.ts');
const server = await import('../src/dsp/server.ts');
const MIGRATIONS = new URL('../eventsandeye/migrations/', import.meta.url);
const BASE = 'http://localhost:8788';
const ADMIN = 'hello@amybo.org', STUDENT = 'ada@student.test', VIEWER = 'carol@labcrafter.test';

function r2() {
	const store = new Map();
	return {
		store,
		async get(k, o) { const b = store.get(k); if (!b) return null; const part = o?.range ? b.slice(o.range.offset, o.range.offset + o.range.length) : b; return { body: part, size: b.byteLength, httpEtag: '"e"' }; },
		async head(k) { const b = store.get(k); return b ? { size: b.byteLength } : null; },
		async put(k, b) { store.set(k, new Uint8Array(b)); },
		async delete(k) { store.delete(k); },
		async list({ prefix }) { return { objects: [...store].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.byteLength })), truncated: false }; },
	};
}
function setup() {
	const DB = d1();
	for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) DB.raw.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
	const exp = DB.raw.prepare("SELECT id FROM remote_experiments WHERE hostname = 'remote.amybo.org'").get().id;
	DB.raw.prepare("INSERT INTO remote_applications (id, name, email, institution, reason, status, experiment_id, consent_at, created_at, updated_at, public_name, name_key, via_code) VALUES ('a1', 'Ada', ?, 'Glasgow', 'r', 'approved', ?, 'x', 'x', 'x', 'Ada L', 'ada l', 'GLAS1234')").run(STUDENT, exp);
	return { DB, DEV_MODE: 'true', ADMIN_EMAILS: ADMIN, DSP_DATA: r2() };
}
async function call(env, who, path, { method = 'GET', json, bytes, headers = {} } = {}) {
	const h = { cookie: `dsp_dev_email=${who}` };
	if (method !== 'GET') h.origin = BASE;
	Object.assign(h, headers);
	if (json) h['content-type'] = 'application/json';
	const request = new Request(`${BASE}/api/dsp/${path}`, { method, headers: h, body: json ? JSON.stringify(json) : bytes });
	const res = await server.dspApi({ env, request, data: {} });
	const type = res.headers.get('content-type') ?? '';
	return { status: res.status, headers: res.headers, data: type.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer()) };
}
const me = async (env, who) => (await call(env, who, 'me')).data;
const named = async (env, who, name) => { const r = await call(env, who, 'name', { method: 'POST', json: { name } }); assert.equal(r.status, 200, JSON.stringify(r.data)); return (await me(env, who)).id; };
const report = (name, extra = {}) => ({ name, key: name.toLowerCase(), title: 'T', report: { v: 1, runs: [], blocks: [] }, updatedAt: 1, ...extra });

test('lab reports: saved under a name, listed for everyone, names unique across people', async () => {
	const env = setup();
	const martin = await named(env, ADMIN, 'Martin');
	const carol = await named(env, VIEWER, 'Carol');
	let r = await call(env, ADMIN, `lab/docs/reports/${martin}`, { method: 'PUT', json: { items: [report('Yeast runs')] } });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	r = await call(env, VIEWER, 'lab/docs/reports');
	assert.equal(r.data.docs.length, 1);
	assert.deepEqual(r.data.docs[0].data.items.map((i) => [i.name, i.key, i.by]), [['Yeast runs', 'yeast runs', 'Martin']]);
	// Someone else cannot take the name (any case), nor write into another person's list, not even an organiser.
	r = await call(env, VIEWER, `lab/docs/reports/${carol}`, { method: 'PUT', json: { items: [report('YEAST RUNS')] } });
	assert.equal(r.status, 409); assert.equal(r.data.code, 'name_taken');
	r = await call(env, VIEWER, `lab/docs/reports/${martin}`, { method: 'PUT', json: { items: [] } });
	assert.equal(r.status, 403);
	r = await call(env, ADMIN, `lab/docs/reports/${carol}`, { method: 'PUT', json: { items: [] } });
	assert.equal(r.status, 403);
	// A viewer can save their own, and replace it.
	r = await call(env, VIEWER, `lab/docs/reports/${carol}`, { method: 'PUT', json: { items: [report('Mine'), report('Other one')] } });
	assert.equal(r.status, 200);
	r = await call(env, VIEWER, `lab/docs/reports/${carol}`, { method: 'PUT', json: { items: [report('Mine'), report('mine')] } });
	assert.equal(r.status, 409);
	r = await call(env, VIEWER, `lab/docs/reports/${carol}`, { method: 'PUT', json: { items: [report('x')] } });
	assert.equal(r.status, 400); assert.equal(r.data.code, 'bad_name');
	assert.equal((await call(env, ADMIN, 'lab/docs/nonsense')).status, 404);
});

test('lab reports: a name is needed first; cross-site writes are refused; too much is refused', async () => {
	const env = setup();
	const id = (await me(env, VIEWER)).id;
	let r = await call(env, VIEWER, `lab/docs/reports/${id}`, { method: 'PUT', json: { items: [] } });
	assert.equal(r.status, 403); assert.equal(r.data.code, 'need_name');
	await named(env, VIEWER, 'Carol');
	r = await call(env, VIEWER, `lab/docs/reports/${id}`, { method: 'PUT', json: { items: [] }, headers: { origin: 'https://elsewhere.example' } });
	assert.equal(r.status, 403);
	const big = report('Big one', { report: { v: 1, pad: 'x'.repeat(950_000) } });
	r = await call(env, VIEWER, `lab/docs/reports/${id}`, { method: 'PUT', json: { items: [big] } });
	assert.equal(r.status, 413);
	assert.throws(() => lab.checkLabReports(Array.from({ length: lab.MAX_REPORTS + 1 }, (_, i) => report(`Report ${i}`)), new Set()), /delete an old one/);
});

test('lab media: organisers and class students upload their own files; viewers cannot; bytes come back with ranges', async () => {
	const env = setup();
	const martin = await named(env, ADMIN, 'Martin');
	const ada = (await me(env, STUDENT)).id;
	const carol = await named(env, VIEWER, 'Carol');
	const jpg = new Uint8Array([0xff, 0xd8, 1, 2, 3, 4, 5, 6, 7, 8]);
	const file = `u-${martin}-abc12345.jpg`;
	let r = await call(env, ADMIN, `lab/media/${file}`, { method: 'PUT', bytes: jpg });
	assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.size, 10);
	assert.equal((await call(env, STUDENT, `lab/media/u-${ada}-abc12345.mp4`, { method: 'PUT', bytes: jpg })).status, 200);
	// A viewer may not upload; nobody may write under someone else's name or an odd one.
	r = await call(env, VIEWER, `lab/media/u-${carol}-abc12345.jpg`, { method: 'PUT', bytes: jpg });
	assert.equal(r.status, 403); assert.equal(r.data.code, 'no_upload');
	assert.equal((await call(env, STUDENT, `lab/media/${file}`, { method: 'PUT', bytes: jpg })).status, 403);
	assert.equal((await call(env, ADMIN, `lab/media/u-${martin}-abc12345.html`, { method: 'PUT', bytes: jpg })).status, 404);
	assert.equal((await call(env, ADMIN, 'lab/media/od-geometry.png', { method: 'PUT', bytes: jpg })).status, 404);
	assert.equal((await call(env, ADMIN, `lab/media/u-${martin}-abc12345.jpg`, { method: 'PUT', bytes: new Uint8Array(0) })).status, 400);
	// Anyone signed in can see it; a byte range gives that part.
	r = await call(env, VIEWER, `lab/media/${file}`);
	assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/jpeg'); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
	assert.deepEqual([...r.data], [...jpg]);
	r = await call(env, VIEWER, `lab/media/${file}`, { headers: { range: 'bytes=2-4' } });
	assert.equal(r.status, 206); assert.equal(r.headers.get('content-range'), 'bytes 2-4/10'); assert.deepEqual([...r.data], [1, 2, 3]);
	assert.equal((await call(env, VIEWER, `lab/media/${file}`, { headers: { range: 'bytes=50-' } })).status, 416);
	// Only its owner deletes it.
	assert.equal((await call(env, STUDENT, `lab/media/${file}`, { method: 'DELETE' })).status, 403);
	assert.equal((await call(env, ADMIN, `lab/media/${file}`, { method: 'DELETE' })).status, 200);
	assert.equal((await call(env, VIEWER, `lab/media/${file}`)).status, 404);
});

test('lab media: the list holds only my own uploads, cleaned', async () => {
	const env = setup();
	const martin = await named(env, ADMIN, 'Martin');
	const carol = await named(env, VIEWER, 'Carol');
	const item = (extra = {}) => ({ id: 'm1', runId: 'mn01/glas26dec', kind: 'image', file: `u-${martin}-abc12345.jpg`, thumbFile: `u-${martin}-abc12345-t.jpg`, name: 'IMG_1.jpg', atMs: 1796391120000, timeSrc: 'exif', shiftS: 120, durS: null, caption: 'Foam\u0000at the top', w: 4000, h: 3000, batch: 'b1', evil: '<script>', ...extra });
	let r = await call(env, ADMIN, `lab/docs/media/${martin}`, { method: 'PUT', json: { items: [item()] } });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	const got = (await call(env, VIEWER, 'lab/docs/media')).data.docs[0].data.items[0];
	assert.equal(got.caption, 'Foam at the top'); assert.equal(got.shiftS, 120); assert.equal(got.by, 'Martin'); assert.equal(got.evil, undefined); assert.equal(got.thumb, null);
	for (const bad of [{ file: `u-${carol}-abc12345.jpg` }, { file: 'od-geometry.png' }, { file: `u-${martin}-abc12345-t.jpg` }, { thumbFile: `u-${carol}-abc12345-t.jpg` }, { runId: '../x' }, { atMs: 'soon' }, { id: 'a b' }, { thumb: 'javascript:alert(1)' }]) {
		r = await call(env, ADMIN, `lab/docs/media/${martin}`, { method: 'PUT', json: { items: [item(bad)] } });
		if ('thumb' in bad) { assert.equal(r.status, 200); assert.equal((await call(env, ADMIN, 'lab/docs/media')).data.docs[0].data.items[0].thumb, null); }
		else assert.ok(r.status === 400 || r.status === 403, `${JSON.stringify(bad)} gave ${r.status}`);
	}
	assert.equal(lab.checkLabMedia([item({ timeSrc: 'psychic', kind: 'hologram', shiftS: 1e12 })], martin)[0].timeSrc, 'file');
	assert.equal(lab.checkLabMedia([item({ shiftS: 1e12 })], martin)[0].shiftS, 3.2e8);
	assert.equal(lab.ownMediaName(`u-${martin}-abc12345.JPG`, martin), false);
});

test('lab page: /DSP/reports and /DSP/reports/<name> serve the report builder; its own files pass through', async () => {
	const env = setup();
	env.ASSETS = { async fetch(r) { const u = new URL(typeof r === 'string' ? r : r.url); return u.pathname === '/dsp/lab/index.html' ? new Response('<head><!--DSP_LAB--></head>') : new Response('no', { status: 404 }); } };
	const page = async (path, who = ADMIN) => server.dspPage({ env, request: new Request(BASE + path, { headers: { cookie: `dsp_dev_email=${who}` } }), data: {} });
	let res = await page('/DSP/reports');
	assert.equal(res.status, 200);
	assert.match(await res.text(), /<base href="\/dsp\/lab\/"><script>window\.DSP_LAB=\{"mode":"api","name":null\}<\/script>/);
	res = await page('/dsp/Reports/Yeast%20runs/');
	assert.match(await res.text(), /"name":"Yeast runs"/);
	assert.equal((await page('/DSP/reports/%3Cscript%3E')).status, 404);
	// Signed out, the page itself opens (its Log in dialog is the way in); every bit of data still needs sign-in.
	assert.equal((await page('/DSP/reports', 'none')).status, 200);
	// Signed out: reading is allowed (data, reports, masters); photos, writing and forking need a sign-in.
	assert.equal((await call(env, 'none', 'lab/docs/reports')).status, 200);
	assert.equal((await call(env, 'none', 'lab/masters')).status, 200);
	assert.equal((await call(env, 'none', 'lab/docs/media')).status, 401);
	assert.equal((await call(env, 'none', 'lab/fork', { method: 'POST', json: { author: 'x', key: 'y' } })).status, 401);
	assert.equal((await call(env, 'none', 'me')).status, 200); // signed out, 'me' answers with no id (the DSP pages are public)
	assert.equal((await call(env, 'none', 'lab/zotero?q=yeast')).status, 401);
	// Log in (local development): sets the cookie and goes back, adding ?signup for a new account; never off-site.
	res = await page('/dsp/login?as=ada%40student.test&to=%2FDSP%2Freports%3Fnew&signup=1');
	assert.equal(res.status, 302);
	assert.equal(res.headers.get('location'), '/DSP/reports?new&signup');
	assert.match(res.headers.get('set-cookie'), /^dsp_dev_email=ada@student\.test; Path=\/; SameSite=Lax; HttpOnly/);
	res = await page('/dsp/login?as=none&to=https%3A%2F%2Fevil.example%2F');
	assert.equal(res.headers.get('location'), '/DSP/reports');
	assert.equal((await page('/dsp/login?as=%3Cx%3E')).status, 404);
	assert.equal(await page('/dsp/lab/'), null);
	assert.equal(await page('/dsp/lab/js/ui/app.js'), null);
	assert.equal((await call(env, ADMIN, 'lab/index.json')).data.experiments.length, 0);
});

test('lab masters API: the organiser sets the master; others read it', async () => {
	const env = setup();
	const run = 'mn01/glas26dec';
	const id = await named(env, ADMIN, 'Organiser');
	let r = await call(env, ADMIN, `lab/docs/reports/${id}`, { method: 'PUT', json: { items: [{ name: 'Class master', report: { runs: [{ id: run }] }, updatedAt: 1 }] } });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	r = await call(env, ADMIN, 'lab/masters', { method: 'POST', json: { op: 'set', run, author: id, key: 'class master' } });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	r = await call(env, VIEWER, 'lab/masters');
	assert.equal(r.data.masters[run].key, 'class master');
	assert.equal(r.data.masters[run].owner, 'umartin', 'the person who set GLAS26DEC up owns it');
	r = await call(env, VIEWER, 'lab/masters', { method: 'POST', json: { op: 'set', run, author: id, key: 'class master' } });
	assert.equal(r.status, 403);
});

// ---------- fork a report ----------

// A signed-in person who is neither organiser nor student (reserved .test domain).
const OUTSIDER = 'dan@nowhere.test';
const reportsOf = async (env, who) => Object.fromEntries((await call(env, who, 'lab/docs/reports')).data.docs.map((d) => [d.id, d.data.items]));

test('lab fork: anyone signed in copies another person\'s report; the original is untouched; provenance is recorded', async () => {
	const env = setup();
	const martin = await named(env, ADMIN, 'Martin');
	const carol = await named(env, VIEWER, 'Carol');
	const orig = report('Yeast runs', { title: 'Two yeast runs', report: { v: 1, title: 'Two yeast runs', runs: [{ id: 'mn01/a' }], blocks: [{ type: 'chart' }] } });
	assert.equal((await call(env, ADMIN, `lab/docs/reports/${martin}`, { method: 'PUT', json: { items: [orig] } })).status, 200);
	const before = env.DB.raw.prepare("SELECT data, updated_at FROM dsp_lab_docs WHERE coll = 'reports' AND author = ?").get(martin);

	// Carol, an outside viewer, may save reports, so she may fork.
	let r = await call(env, VIEWER, 'lab/fork', { method: 'POST', json: { author: martin, key: 'yeast runs' } });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	assert.equal(r.data.name, 'Yeast runs copy');
	assert.deepEqual(r.data.forkedFrom, { author: martin, key: 'yeast runs', name: 'Yeast runs', by: 'Martin' });
	const all = await reportsOf(env, VIEWER);
	const copy = all[carol][0];
	assert.equal(copy.key, 'yeast runs copy');
	assert.equal(copy.by, 'Carol');
	assert.equal(copy.title, 'Two yeast runs (copy)');
	assert.equal(copy.report.title, 'Two yeast runs (copy)');
	assert.deepEqual(copy.report.runs, orig.report.runs);
	assert.deepEqual(copy.report.blocks, orig.report.blocks);
	assert.deepEqual(copy.forkedFrom, { author: martin, key: 'yeast runs', name: 'Yeast runs', by: 'Martin' });
	// The original: same bytes, same time.
	assert.deepEqual(env.DB.raw.prepare("SELECT data, updated_at FROM dsp_lab_docs WHERE coll = 'reports' AND author = ?").get(martin), before);

	// The copy is Carol's to edit at once; the provenance stays across her saves, even though the page never sends it.
	r = await call(env, VIEWER, `lab/docs/reports/${carol}`, { method: 'PUT', json: { items: [{ ...copy, forkedFrom: undefined, title: 'Mine now', report: { v: 1, title: 'Mine now', runs: [], blocks: [] } }] } });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	const after = (await reportsOf(env, VIEWER))[carol][0];
	assert.equal(after.title, 'Mine now');
	assert.deepEqual(after.forkedFrom, copy.forkedFrom);
	assert.deepEqual(env.DB.raw.prepare("SELECT data, updated_at FROM dsp_lab_docs WHERE coll = 'reports' AND author = ?").get(martin), before);

	// A forged provenance on a plain save is dropped.
	r = await call(env, VIEWER, `lab/docs/reports/${carol}`, { method: 'PUT', json: { items: [after, report('Plain', { forkedFrom: { author: martin, key: 'yeast runs', name: 'Yeast runs', by: 'Martin' } })] } });
	assert.equal(r.status, 200);
	const plain = (await reportsOf(env, VIEWER))[carol].find((i) => i.key === 'plain');
	assert.equal(plain.forkedFrom, undefined);

	// Martin still cannot change Carol's copy, nor Carol Martin's original.
	assert.equal((await call(env, ADMIN, `lab/docs/reports/${carol}`, { method: 'PUT', json: { items: [] } })).status, 403);
	assert.equal((await call(env, VIEWER, `lab/docs/reports/${martin}`, { method: 'PUT', json: { items: [] } })).status, 403);
});

test('lab fork: my own report too, with a free name each time; the same rules as saving; missing reports', async () => {
	const env = setup();
	const ada = (await me(env, STUDENT)).id;
	await call(env, STUDENT, `lab/docs/reports/${ada}`, { method: 'PUT', json: { items: [report('Growth check')] } });
	let r = await call(env, STUDENT, 'lab/fork', { method: 'POST', json: { author: ada, key: 'Growth Check' } });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	assert.equal(r.data.name, 'Growth check copy');
	r = await call(env, STUDENT, 'lab/fork', { method: 'POST', json: { author: ada, key: 'growth check' } });
	assert.equal(r.data.name, 'Growth check copy 2');
	// A fork of a fork points at its own parent.
	r = await call(env, STUDENT, 'lab/fork', { method: 'POST', json: { author: ada, key: 'growth check copy' } });
	assert.equal(r.data.name, 'Growth check copy copy');
	assert.equal(r.data.forkedFrom.key, 'growth check copy');
	const mine = (await reportsOf(env, STUDENT))[ada];
	assert.deepEqual(mine.map((i) => i.key), ['growth check', 'growth check copy', 'growth check copy 2', 'growth check copy copy']);
	assert.equal(mine[0].forkedFrom, undefined);
	assert.deepEqual(mine[1].forkedFrom, { author: ada, key: 'growth check', name: 'Growth check', by: 'Ada L' });

	// Long names are cut at a word to fit 24 characters; names taken by anyone are skipped.
	assert.deepEqual(lab.forkName('Twenty four char name ab', new Set()), { name: 'Twenty four char copy', key: 'twenty four char copy' });
	assert.equal(lab.forkName('Yeast', new Set(['yeast copy', 'yeast copy 2'])).name, 'Yeast copy 3');
	assert.equal(lab.forkTitle('', 'Yeast'), 'Yeast (copy)');
	assert.equal(lab.forkTitle('x'.repeat(120), 'Yeast').length, 120);

	// Same rule as saving: a public name first, the page's own origin, and the report count.
	const dan = (await me(env, OUTSIDER)).id;
	r = await call(env, OUTSIDER, 'lab/fork', { method: 'POST', json: { author: ada, key: 'growth check' } });
	assert.equal(r.status, 403); assert.equal(r.data.code, 'need_name');
	await named(env, OUTSIDER, 'Dan');
	r = await call(env, OUTSIDER, 'lab/fork', { method: 'POST', json: { author: ada, key: 'growth check' }, headers: { origin: 'https://elsewhere.example' } });
	assert.equal(r.status, 403);
	assert.equal((await reportsOf(env, STUDENT))[dan], undefined);
	r = await call(env, OUTSIDER, 'lab/fork', { method: 'GET' });
	assert.equal(r.status, 404);
	await call(env, OUTSIDER, `lab/docs/reports/${dan}`, { method: 'PUT', json: { items: Array.from({ length: lab.MAX_REPORTS }, (_, i) => report(`Report ${i}`)) } });
	r = await call(env, OUTSIDER, 'lab/fork', { method: 'POST', json: { author: ada, key: 'growth check' } });
	assert.equal(r.status, 413); assert.equal(r.data.code, 'quota_exceeded');

	// A report that is not there (wrong author, deleted, nonsense).
	for (const body of [{ author: dan, key: 'growth check' }, { author: ada, key: 'nothing here' }, { author: 'x', key: '' }, {}]) {
		r = await call(env, STUDENT, 'lab/fork', { method: 'POST', json: body });
		assert.equal(r.status, 404, JSON.stringify(body)); assert.equal(r.data.code, 'not_found');
	}
});

test('lab fork: the page\'s store against this server: Fork, open the copy, edit it; provenance links only while the original exists', async () => {
	const env = setup();
	const { createStore } = await import('../public/dsp/lab/js/data/store.js');
	const martin = await named(env, ADMIN, 'Martin');
	const ada = (await me(env, STUDENT)).id;
	const storeFor = (who, id, name) => createStore({
		mode: 'api', apiBase: '/api/dsp/lab/', me: { id, name },
		fetchImpl: async (url, init = {}) => {
			const headers = { cookie: `dsp_dev_email=${who}`, ...(init.headers || {}) };
			if ((init.method || 'GET') !== 'GET') headers.origin = BASE;
			return server.dspApi({ env, request: new Request(BASE + url, { method: init.method || 'GET', headers, body: init.body }), data: {} });
		},
	});
	const sm = storeFor(ADMIN, martin, 'Martin');
	const sa = storeFor(STUDENT, ada, 'Ada L');
	await sm.saveReport('OD drift', { title: 'OD drift', runs: [], blocks: [] });
	const list = await sa.listReports();
	const it = list.find((x) => x.key === 'od drift');
	assert.equal(it.author, martin); assert.equal(it.mine, false);
	const res = await sa.forkReport(it.author, it.key);
	assert.equal(res.name, 'OD drift copy');
	let got = await sa.getReport(res.key);
	assert.equal(got.mine, true);
	assert.equal(got.report.title, 'OD drift (copy)');
	assert.deepEqual(got.forkedFrom, { author: martin, key: 'od drift', name: 'OD drift', by: 'Martin', live: true });
	// Edit the copy at once.
	await sa.saveReport(res.name, { ...got.report, title: 'My take' });
	got = await sa.getReport(res.key);
	assert.equal(got.report.title, 'My take');
	assert.equal(got.forkedFrom.live, true);
	assert.equal((await sm.getReport('od drift')).report.title, 'OD drift');
	// The original deleted: the copy keeps the text, without a link.
	await sm.deleteReport('od drift');
	got = await sa.getReport(res.key);
	assert.deepEqual(got.forkedFrom, { author: martin, key: 'od drift', name: 'OD drift', by: 'Martin', live: false });
	await assert.rejects(sa.forkReport(martin, 'od drift'), (e) => e.code === 'not_found');
});

test('master reports: organisers choose the first, the owner pulls forks unless "no pull", and hands over by consent', () => {
	const { masterChange, cleanMasters } = lab;
	const rep = (runs, extra = {}) => ({ name: 'R', key: 'r', title: '', report: { runs: runs.map((id) => ({ id })) }, updatedAt: 0, ...extra });
	const store = { ua1: { mine: rep(['mn01/glas26dec']) }, ub2: { fork: { ...rep(['mn01/glas26dec']), key: 'fork' }, closed: { ...rep(['mn01/glas26dec'], { noPull: true }), key: 'closed' } } };
	const find = (a, k) => store[a] && store[a][k];
	const admin = { id: 'ua1', admin: true }, bob = { id: 'ub2', admin: false }, eve = { id: 'uc3', admin: false };
	const run = 'mn01/glas26dec';
	assert.throws(() => masterChange({}, { op: 'set', run, author: 'ub2', key: 'fork' }, bob, find, 1), /set up this experiment/);
	// Whoever set the experiment up chooses the first and owns it, also when an organiser does it for them.
	assert.equal(masterChange({}, { op: 'set', run, author: 'ub2', key: 'fork' }, { ...bob, setupBy: 'ub2' }, find, 1)[run].owner, 'ub2');
	assert.equal(masterChange({}, { op: 'set', run, author: 'ua1', key: 'mine' }, { ...admin, setupBy: 'ub2' }, find, 1)[run].owner, 'ub2');
	let m = masterChange({}, { op: 'set', run, author: 'ua1', key: 'mine' }, admin, find, 1);
	assert.deepEqual(m[run], { author: 'ua1', key: 'r', owner: 'ua1', at: 1 });
	// Pull a fork; never one marked no pull; never someone else changing it.
	m = masterChange(m, { op: 'set', run, author: 'ub2', key: 'fork' }, admin, find, 2);
	assert.equal(m[run].author, 'ub2');
	assert.equal(m[run].owner, 'ua1');
	assert.throws(() => masterChange(m, { op: 'set', run, author: 'ub2', key: 'closed' }, admin, find, 3), /no pull/);
	assert.throws(() => masterChange(m, { op: 'set', run, author: 'ua1', key: 'mine' }, bob, find, 3), /Only the owner/);
	assert.throws(() => masterChange(m, { op: 'set', run: 'mn01/other', author: 'ua1', key: 'mine' }, admin, find, 3), /does not show/);
	// Hand-over: asked by the owner, accepted only by the person asked.
	m = masterChange(m, { op: 'request', run, to: 'ub2' }, admin, find, 4);
	assert.equal(m[run].transferTo, 'ub2');
	assert.throws(() => masterChange(m, { op: 'accept', run }, eve, find, 5), /Nobody has asked you/);
	const declined = masterChange(m, { op: 'decline', run }, bob, find, 5);
	assert.equal(declined[run].transferTo, undefined);
	m = masterChange(m, { op: 'accept', run }, bob, find, 6);
	assert.equal(m[run].owner, 'ub2');
	assert.equal(m[run].transferTo, undefined);
	// Their own no-pull report is theirs to choose.
	m = masterChange(m, { op: 'set', run, author: 'ub2', key: 'closed' }, bob, find, 7);
	assert.equal(m[run].key, 'closed');
	assert.deepEqual(cleanMasters(JSON.parse(JSON.stringify(m))), m);
	assert.deepEqual(cleanMasters({ 'bad id': m[run], [run]: { author: 'x' } }), {});
});

test('zotero items become references', async () => {
	const { zoteroRef } = await import('../src/dsp/lab.ts');
	const r = zoteroRef('ABCD1234', { title: 'Hydrogen-oxidising bacteria  for food', date: '2021-03-01', DOI: '10.1000/xyz', publicationTitle: 'J. Food', creators: [{ lastName: 'Smith' }, { lastName: 'Jones' }, { lastName: 'Lee' }] }, '6719845');
	assert.deepEqual(r, { key: 'ABCD1234', short: 'Smith et al. 2021', text: 'Smith et al. (2021). Hydrogen-oxidising bacteria for food. J. Food.', url: 'https://doi.org/10.1000/xyz' });
	assert.equal(zoteroRef('K', { title: 'T', url: 'javascript:x' }, '1').url, 'https://www.zotero.org/groups/1/items/K');
});

test('saved reports keep "no pull"', () => {
	const out = lab.checkLabReports([{ name: 'Closed one', report: { runs: [] }, noPull: true }, { name: 'Open one', report: { runs: [] }, noPull: 'yes' }], new Set());
	assert.equal(out[0].noPull, true);
	assert.equal(out[1].noPull, undefined);
});
