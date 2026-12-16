import { existsSync as haveFixtures } from 'node:fs'; if (!haveFixtures(new URL('./fixtures/exp/glas26dec.json', import.meta.url))) { console.log('# Lab experiment files absent (tests/lab/fixtures): skipped'); process.exit(0); }
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createSource, memoryKv, openIdbKv } from '../../public/dsp/lab/js/data/source.js';
import { createStore } from '../../public/dsp/lab/js/data/store.js';
import { newReport, addRun } from '../../public/dsp/lab/js/core/report.js';

const DATA = fileURLToPath(new URL('./fixtures/', import.meta.url));

/** Fake fetch serving lab/data files from disk. */
function diskFetch(log = []) {
	return async (url) => {
		log.push(url);
		const m = /^\/api\/dsp\/data\/(.+)$/.exec(url);
		if (!m) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'nope' }) };
		try {
			const text = await readFile(DATA + m[1], 'utf8');
			return { ok: true, status: 200, json: async () => JSON.parse(text) };
		} catch {
			return { ok: false, status: 404, json: async () => ({ ok: false, error: 'nope' }) };
		}
	};
}

test('memoryKv behaves like a key-value store', async () => {
	const kv = memoryKv();
	assert.equal(await kv.get('a'), undefined);
	const v = { x: new Float64Array([1, 2]) };
	await kv.set('a', v);
	v.x[0] = 9;
	assert.equal((await kv.get('a')).x[0], 1);
	await kv.set('b', 2);
	assert.deepEqual((await kv.keys()).sort(), ['a', 'b']);
	await kv.del('a');
	assert.deepEqual(await kv.keys(), ['b']);
	assert.equal(typeof openIdbKv, 'function');
});

test('source catalogue, load and spark', async () => {
	const calls = [];
	const src = createSource({ base: '/api/dsp/data/', fetchImpl: diskFetch(calls), idb: memoryKv() });
	const cat = await src.catalogue();
	const server = cat.filter((e) => e.origin === 'amybo');
	assert.ok(server.length >= 2);
	const g = server.find((e) => e.slug === 'glas26dec');
	assert.equal(g.id, 'mn01/glas26dec');
	assert.equal(g.unit, 'mn01');
	assert.equal(g.simulated, false);
	assert.equal(g.t0Ms, Date.parse('2026-12-04T13:31:00Z'));
	assert.ok(g.hours > 90 && g.angles.length === 3);
	assert.equal(g.spark, null);
	const ex = cat.filter((e) => e.origin === 'example');
	assert.equal(ex.length, 6);
	assert.ok(ex.every((e) => e.simulated && e.id.startsWith('example/') && e.spark.length === 60));
	assert.equal(cat.length, server.length + 6);

	const run = await src.load('mn01/glas26dec');
	assert.equal(run.id, 'mn01/glas26dec');
	assert.ok(run.series.od90.t instanceof Float64Array);
	const n = calls.length;
	assert.equal(await src.load('mn01/glas26dec'), run);
	assert.equal(calls.length, n);
	const spark = (await src.catalogue()).find((e) => e.id === 'mn01/glas26dec').spark;
	assert.equal(spark.length, 60);
	assert.ok(spark.every(Number.isFinite));

	const e1 = await src.load('example/b2');
	assert.equal(e1.simulated, true);
	await assert.rejects(src.load('example/zz'), /Unknown example/);
	await assert.rejects(src.load('mn01/missing'), /Could not load missing \(404\)/);
	await assert.rejects(src.load('import/none'), /no longer stored/);
});

test('source survives a missing server list', async () => {
	const src = createSource({ base: '/nowhere/', fetchImpl: async () => { throw new Error('offline'); }, idb: memoryKv() });
	const cat = await src.catalogue();
	assert.equal(cat.length, 6);
	await assert.rejects(src.load('mn01/x'), /Could not reach the server/);
});

test('source imports files into the kv and removes them', async () => {
	const kv = memoryKv();
	const src = createSource({ base: '/api/dsp/data/', fetchImpl: diskFetch(), idb: kv });
	const rows = ['timestamp_localtime,experiment,pioreactor_unit,timestamp,od_reading,angle,channel'];
	for (let i = 0; i < 40; i++) {
		const ts = new Date(Date.UTC(2026, 11, 5, 10, 0, i * 30)).toISOString();
		rows.push(`x,Tester,unit1,${ts},${(0.05 * Math.exp(i / 10)).toFixed(4)},90,2`);
	}
	const file = { name: 'Tester-od_readings-1.csv', text: async () => rows.join('\n') + '\n' };
	const runs = await src.importFiles([file]);
	assert.equal(runs.length, 1);
	assert.equal(runs[0].origin, 'import');
	assert.match(runs[0].id, /^import\//);
	const fresh = createSource({ base: '/api/dsp/data/', fetchImpl: diskFetch(), idb: kv });
	const cat = (await fresh.catalogue()).filter((e) => e.origin === 'import');
	assert.equal(cat.length, 1);
	assert.equal(cat[0].spark.length, 60);
	const back = await fresh.load(runs[0].id);
	assert.ok(back.series.od90.v instanceof Float64Array);
	assert.equal(back.series.od90.v.length, 40);
	await fresh.removeImport(runs[0].id);
	assert.equal((await fresh.catalogue()).filter((e) => e.origin === 'import').length, 0);
	await assert.rejects(src.importFiles([{ name: 'bad.csv', text: async () => 'a,b\n1,2\n' }]), Error);
	await assert.rejects(src.importFiles([{ name: 'x.csv', text: async () => { throw new Error('io'); } }]), /Could not read x.csv/);
});

/** Fake docs and media server for the api adapter; the signed-in person is `who`. */
function fakeServer(who) {
	const docs = new Map();
	const media = new Map();
	const hits = [];
	const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
	const fetchImpl = async (url, init = {}) => {
		const method = init.method || 'GET';
		hits.push(`${method} ${url}`);
		let m;
		if (url === '/api/dsp/docs/boom') return json(500, { ok: false, error: 'Disk full', code: 'disk' });
		if ((m = /^\/api\/dsp\/docs\/(\w+)$/.exec(url)) && method === 'GET') {
			const list = [...(docs.get(m[1]) || new Map())].map(([id, items]) => ({ id, data: { items } }));
			return json(200, { ok: true, docs: list });
		}
		if ((m = /^\/api\/dsp\/docs\/(\w+)\/([^/]+)$/.exec(url)) && method === 'PUT') {
			if (!who.id) return json(401, { ok: false, error: 'Sign in first' });
			if (decodeURIComponent(m[2]) !== who.id) return json(403, { ok: false, error: 'Not yours', code: 'forbidden' });
			const items = JSON.parse(init.body).items;
			if (m[1] === 'reports') {
				for (const [id, its] of docs.get('reports') || []) {
					if (id !== who.id && its.some((x) => items.some((y) => y.key === x.key))) return json(409, { ok: false, error: 'Name taken', code: 'name_taken' });
				}
			}
			if (!docs.has(m[1])) docs.set(m[1], new Map());
			docs.get(m[1]).set(who.id, items);
			return json(200, { ok: true });
		}
		if ((m = /^\/api\/dsp\/media\/(.+)$/.exec(url)) && method === 'PUT') {
			if (!m[1].startsWith(`u-${who.id}-`)) return json(403, { ok: false, error: 'Bad file name', code: 'forbidden' });
			media.set(m[1], { body: init.body, type: init.headers && init.headers['Content-Type'] });
			return json(200, { ok: true });
		}
		return json(404, { ok: false, error: 'No such endpoint' });
	};
	return { fetchImpl, docs, media, hits };
}

/** Make the two adapters under one shared suite. */
function makers() {
	return {
		local: async () => {
			const created = [];
			const revoked = [];
			const store = createStore({
				mode: 'local', kv: memoryKv(), me: { id: 'u1', name: 'Una' }, now: () => 1000,
				createObjectURL: (b) => { created.push(b); return 'blob:test/' + created.length; },
				revokeObjectURL: (u) => revoked.push(u),
			});
			return { store, expectUrl: (m) => assert.match(store.mediaUrl(m), /^blob:test\//), after: () => assert.ok(revoked.length >= 1) };
		},
		api: async () => {
			const srv = fakeServer({ id: 'u1' });
			const store = createStore({ mode: 'api', apiBase: '/api/dsp/', me: { id: 'u1', name: 'Una' }, fetchImpl: srv.fetchImpl, now: () => 1000 });
			return {
				store, srv,
				expectUrl: (m) => assert.match(store.mediaUrl(m), /^\/api\/dsp\/media\/u-u1-[0-9a-z]{8}\.png$/),
				after: () => assert.equal(srv.media.size, 2),
			};
		},
	};
}

for (const [mode, make] of Object.entries(makers())) {
	test(`store ${mode}: reports full cycle`, async () => {
		const { store } = await make();
		assert.deepEqual(await store.listReports(), []);
		assert.equal(await store.getReport('nothing here'), null);
		let rep = addRun(newReport(), 'example/a1');
		rep = { ...rep, title: 'Größe 🙂' };
		assert.deepEqual(await store.saveReport('  My Report ', rep), { name: 'My Report', key: 'my report' });
		await store.saveReport('Second', { title: 'two' });
		const list = await store.listReports();
		assert.equal(list.length, 2);
		assert.ok(list.every((x) => x.mine && x.by && x.updatedAt === 1000));
		assert.deepEqual(list.map((x) => x.key).sort(), ['my report', 'second']);
		const got = await store.getReport('MY REPORT');
		assert.equal(got.name, 'My Report');
		assert.equal(got.mine, true);
		assert.equal(got.report.title, 'Größe 🙂');
		assert.equal(got.report.runs[0].id, 'example/a1');
		await store.saveReport('my report', { title: 'changed' });
		assert.equal((await store.listReports()).length, 2);
		assert.equal((await store.getReport('my report')).report.title, 'changed');
		await assert.rejects(store.saveReport('x', rep), (e) => e.code === 'bad_name');
		await store.deleteReport('my report');
		assert.equal(await store.getReport('my report'), null);
		assert.equal((await store.listReports()).length, 1);
	});

	test(`store ${mode}: media full cycle`, async () => {
		const { store, expectUrl, after } = await make();
		const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
		const item = await store.addMedia({ runId: 'example/a1', kind: 'image', name: 'IMG_1.PNG', atMs: 5, shiftS: 0, caption: '' }, blob);
		assert.ok(item.id && item.file && item.by);
		expectUrl(item);
		await store.addMedia({ runId: 'example/b1', kind: 'image', name: 'other.png', atMs: 6, shiftS: 0, caption: '' }, blob);
		const list = await store.listMedia(['example/a1']);
		assert.equal(list.length, 1);
		assert.equal(list[0].id, item.id);
		assert.equal((await store.listMedia(['example/a1', 'example/b1'])).length, 2);
		assert.deepEqual(await store.listMedia([]), []);
		const patched = await store.patchMedia(item.id, { shiftS: 90, caption: 'cloudy', id: 'hack', file: 'hack' });
		assert.equal(patched.shiftS, 90);
		assert.equal(patched.id, item.id);
		assert.equal(patched.file, item.file);
		assert.equal((await store.listMedia(['example/a1']))[0].caption, 'cloudy');
		await assert.rejects(store.patchMedia('missing', {}), (e) => e.code === 'not_found');
		await store.removeMedia(item.id);
		assert.equal((await store.listMedia(['example/a1'])).length, 0);
		after();
	});
}

test('store api: bytes uploaded with the blob as body and content type', async () => {
	const srv = fakeServer({ id: 'u1' });
	const store = createStore({ mode: 'api', me: { id: 'u1', name: 'Una' }, fetchImpl: srv.fetchImpl });
	const blob = new Blob(['abc'], { type: 'video/mp4' });
	const item = await store.addMedia({ runId: 'r', kind: 'video', name: 'noext', atMs: 1, shiftS: 0 }, blob);
	assert.match(item.file, /^u-u1-[0-9a-z]{8}\.mp4$/);
	const sent = srv.media.get(item.file);
	assert.equal(sent.body, blob);
	assert.equal(sent.type, 'video/mp4');
});

test('store api: other people, name_taken and error mapping', async () => {
	const srv = fakeServer({ id: 'u1' });
	srv.docs.set('reports', new Map([['u2', [{ name: 'Shared', key: 'shared', title: 'T', report: { title: 'theirs' }, updatedAt: 5, by: 'Bea' }]]]));
	srv.docs.set('media', new Map([['u2', [{ id: 'mx', runId: 'example/a1', file: 'u-u2-aaaaaaaa.jpg', atMs: 1, by: 'Bea' }]]]));
	const store = createStore({ mode: 'api', me: { id: 'u1', name: 'Una' }, fetchImpl: srv.fetchImpl });

	const list = await store.listReports();
	assert.deepEqual(list, [{ name: 'Shared', key: 'shared', title: 'T', updatedAt: 5, by: 'Bea', mine: false, author: 'u2' }]);
	const theirs = await store.getReport('shared');
	assert.equal(theirs.mine, false);
	assert.equal(theirs.report.title, 'theirs');
	await assert.rejects(store.saveReport('SHARED', {}), (e) => e.code === 'name_taken');
	assert.equal(srv.hits.filter((h) => h.startsWith('PUT')).length, 0);

	const m = await store.listMedia(['example/a1']);
	assert.equal(m.length, 1);
	assert.equal(store.mediaUrl(m[0]), '/api/dsp/media/u-u2-aaaaaaaa.jpg');
	await assert.rejects(store.patchMedia('mx', { caption: 'x' }), (e) => e.code === 'not_found');
	assert.equal(srv.docs.get('media').get('u2')[0].caption, undefined);

	await store.saveReport('Mine', { title: 'a' });
	assert.equal(srv.docs.get('reports').get('u2').length, 1);
	assert.equal(srv.docs.get('reports').get('u1').length, 1);
	await store.deleteReport('shared');
	assert.equal(srv.docs.get('reports').get('u2').length, 1);

	const lines = srv.hits.filter((h) => h === 'PUT /api/dsp/docs/reports/u1');
	assert.equal(lines.length, 2);

	const server409 = createStore({ mode: 'api', me: { id: 'u1' }, fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'Name taken', code: 'name_taken' }) }) });
	await assert.rejects(server409.listReports(), (e) => e.code === 'name_taken' && e.message === 'Name taken');
	const e500 = createStore({ mode: 'api', apiBase: '/api/dsp', me: { id: 'u1' }, fetchImpl: async () => ({ ok: false, status: 500, json: async () => { throw new Error('html'); } }) });
	await assert.rejects(e500.listReports(), (e) => e.code === 'http_500' && /500/.test(e.message));
	const e401 = createStore({ mode: 'api', me: null, fetchImpl: srv.fetchImpl });
	await assert.rejects(e401.saveReport('Valid', {}), (e) => e.code === 'sign_in');
	const down = createStore({ mode: 'api', me: { id: 'u1' }, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
	await assert.rejects(down.listReports(), (e) => e.code === 'network');
	const unauth = createStore({ mode: 'api', me: { id: 'u1' }, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: 'Please sign in' }) }) });
	await assert.rejects(unauth.saveReport('Valid', {}), (e) => e.code === 'sign_in' && e.message === 'Please sign in');
	assert.throws(() => createStore({ mode: 'weird' }), /Unknown store mode/);
});

/** A key-value store whose every call fails (private browsing). */
function brokenKv() {
	const no = async () => { throw new Error('Browser storage is not available'); };
	return { get: no, set: no, del: no, keys: no };
}

test('source: failing browser storage keeps the list and holds imports in memory', async () => {
	const src = createSource({ base: '/api/dsp/data/', fetchImpl: diskFetch(), idb: brokenKv() });
	const cat = await src.catalogue();
	assert.ok(cat.some((e) => e.id === 'mn01/glas26dec'));
	assert.equal(cat.filter((e) => e.origin === 'example').length, 6);
	const rows = ['experiment,pioreactor_unit,timestamp,od_reading,angle,channel'];
	for (let i = 0; i < 30; i++) rows.push(`T,u1,${new Date(Date.UTC(2026, 11, 5, 10, i)).toISOString()},${0.1 + i / 100},90,2`);
	const runs = await src.importFiles([{ name: 'T-od_readings.csv', text: async () => rows.join('\n') }]);
	assert.equal(runs.length, 1);
	assert.equal(src.storage(), 'memory');
	assert.ok((await src.catalogue()).some((e) => e.id === runs[0].id && e.origin === 'import'));
	assert.equal((await src.load(runs[0].id)).id, runs[0].id);
	await src.removeImport(runs[0].id);
	assert.ok(!(await src.catalogue()).some((e) => e.origin === 'import'));
	await assert.rejects(src.load('import/none'), /no longer stored/);
});

test('source: extra index, catalogue sparklines and shared loads', async () => {
	const log = [];
	const disk = diskFetch(log);
	let slow = 0;
	const fetchImpl = async (url) => {
		if (url === '/api/dsp/lab/index.json') {
			return { ok: true, status: 200, json: async () => ({ experiments: [
				{ slug: 'class-a', unit: 'mn02', label: 'Class A', t0: '2026-12-01T10:00:00Z', hours: 5, spark: [1, 2, 3] },
				{ slug: 'glas26dec', unit: 'mn01' }, // duplicate of the main list: dropped
				{ slug: 'bad-spark', spark: [1, 'x'] },
				null, { label: 'no slug' },
			] }) };
		}
		if (url.endsWith('exp/glas26dec.json')) {
			slow++;
			await new Promise((r) => setTimeout(r, 20));
		}
		return disk(url);
	};
	const src = createSource({ base: '/api/dsp/data/', fetchImpl, idb: memoryKv(), extraIndex: '/api/dsp/lab/index.json' });
	const cat = await src.catalogue();
	const a = cat.find((e) => e.id === 'mn02/class-a');
	assert.equal(a.label, 'Class A');
	assert.deepEqual(a.spark, [1, 2, 3]);
	assert.equal(cat.filter((e) => e.id === 'mn01/glas26dec').length, 1);
	assert.equal(cat.find((e) => e.slug === 'bad-spark').spark, null);
	assert.ok(!cat.some((e) => e.label === 'no slug'));
	const [r1, r2] = await Promise.all([src.load('mn01/glas26dec'), src.load('mn01/glas26dec')]);
	assert.equal(r1, r2);
	assert.equal(slow, 1);
	const failing = createSource({ base: '/api/dsp/data/', fetchImpl: async (u) => (u.includes('/lab/') ? { ok: false, status: 500, json: async () => ({}) } : disk(u)), idb: memoryKv(), extraIndex: '/api/dsp/lab/index.json' });
	assert.ok((await failing.catalogue()).some((e) => e.id === 'mn01/glas26dec'));
});
