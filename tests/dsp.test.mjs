// DSP story pages (amybo.org/DSP/<EXPERIMENT>/<Name>): the real src/dsp/ code against an in-memory SQLite stand-in for
// D1 with every migration applied. People are chosen with the local-development cookie (DEV_MODE, localhost only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { d1 } from './helpers/d1.mjs';

register('./helpers/ts-resolve.mjs', import.meta.url);
const core = await import('../src/dsp/core.ts');
const server = await import('../src/dsp/server.ts');
const MIGRATIONS = new URL('../eventsandeye/migrations/', import.meta.url);
const BASE = 'http://localhost:8788';

function setup(extra = {}) {
	const DB = d1();
	for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) DB.raw.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
	const exp = DB.raw.prepare("SELECT id FROM remote_experiments WHERE hostname = 'remote.amybo.org'").get().id;
	const add = DB.raw.prepare("INSERT INTO remote_applications (id, name, email, institution, reason, status, experiment_id, consent_at, created_at, updated_at, public_name, name_key, via_code) VALUES (?, ?, ?, 'Glasgow', 'course', 'approved', ?, 'x', 'x', 'x', ?, ?, ?)");
	add.run('a1', 'Ada', 'ada@student.test', exp, 'Ada L', 'ada l', 'GLAS1234');
	add.run('a2', 'Eve', 'eve@elsewhere.test', exp, 'Eve O', 'eve o', null); // approved by hand, no class code
	return { DB, DEV_MODE: 'true', ADMIN_EMAILS: 'hello@amybo.org', ...extra };
}
async function call(env, who, path, body, method = body ? 'POST' : 'GET') {
	const headers = { cookie: `dsp_dev_email=${who}` };
	if (method !== 'GET') Object.assign(headers, { 'content-type': 'application/json', origin: BASE });
	const request = new Request(`${BASE}/api/dsp/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
	const res = await server.dspApi({ env, request, data: {} });
	return { status: res.status, data: await res.json() };
}
const poll = (env, who) => call(env, who, 'poll?exp=GLAS26DEC&owner=Martin');

test('suggestion titles: 3 to 60 characters, cleaned', () => {
	assert.equal(core.checkSuggestion({ title: '  Lower   the stirring speed ' }).title, 'Lower the stirring speed');
	assert.throws(() => core.checkSuggestion({ title: 'ab' }), /short title/);
	assert.throws(() => core.checkSuggestion({ title: 'x'.repeat(61) }), /60 characters/);
	assert.equal(core.checkSuggestion({ title: 'x'.repeat(60) }).title.length, 60);
	assert.equal(core.checkSuggestion({ title: 'Lower speed', text: 'a'.repeat(900) }).body.length, core.MAX_BODY);
});

test('forum posts become plain text: no markup survives', () => {
	const t = core.cookedToText('<p>Hi <a href="x">there</a> &amp; <script>alert(1)</script>you</p><div class="lightbox-wrapper"><img src="y" alt="Imgur"><div class="meta"><span>Imgur</span><span>4032×3024 2.35 MB</span></div></div><p>Two &lt;b&gt;</p>');
	assert.equal(t, 'Hi there & you\n\n[picture]\n\nTwo <b>');
	const topic = core.parseTopic({ id: 52, title: 'CO2 sparger drawback', slug: 'co2-sparger-drawback', posts_count: 3, post_stream: { posts: [
		{ post_number: 1, username: 'Martin', name: 'Martin Currie', created_at: '2023-12-19T15:33:54.000Z', cooked: '<p>Hello</p>', post_type: 1 },
		{ post_number: 2, username: 'gendor', cooked: '<p>Small action</p>', post_type: 3 },
		{ post_number: 3, username: 'x', cooked: '<p>hidden</p>', hidden: true },
	] } }, 'https://forum.amybo.org');
	assert.equal(topic.url, 'https://forum.amybo.org/t/co2-sparger-drawback/52');
	assert.deepEqual(topic.posts.map((p) => [p.n, p.user, p.text, p.url]), [[1, 'Martin', 'Hello', 'https://forum.amybo.org/t/co2-sparger-drawback/52/1']]);
	assert.equal(core.topicId('https://forum.amybo.org/t/co2-sparger-drawback/52/3'), 52);
	assert.throws(() => core.topicId('https://evil.example/t/x/52'), /forum\.amybo\.org/);
});

test('roles: class-code students and admins are owners; everyone else signed in is a viewer', async () => {
	const env = setup();
	assert.equal((await call(env, 'ada@student.test', 'me?exp=glas26dec')).data.role, 'owner');
	assert.equal((await call(env, 'hello@amybo.org', 'me?exp=glas26dec')).data.role, 'owner');
	assert.equal((await call(env, 'eve@elsewhere.test', 'me?exp=glas26dec')).data.role, 'viewer');
	assert.equal((await call(env, 'carol@labcrafter.test', 'me?exp=glas26dec')).data.role, 'viewer');
	// Signed out, the pages still read: 'me' answers with no id, so the page shows its Log in button.
	assert.equal((await call(env, 'none', 'me')).data.id, '');
	// The story owner in the link, any case.
	assert.equal((await call(env, 'carol@labcrafter.test', 'me?exp=GLAS26DEC&owner=mArTiN')).data.ownerId, 'umartin');
	assert.match((await call(env, 'carol@labcrafter.test', 'me?exp=glas26dec&owner=Nobody')).data.ownerError, /Nobody/);
});

test('one vote each, changeable; Other with a short title; results split by role', async () => {
	const env = setup();
	const p0 = (await poll(env, 'carol@labcrafter.test')).data.poll;
	assert.equal(p0.question, 'Should we test this hypothesis, and if so how?');
	assert.equal(p0.results, null, 'results hidden before voting');
	// A viewer must choose a name first.
	assert.equal((await call(env, 'carol@labcrafter.test', 'vote', { poll: p0.id, choice: 'o:pause' })).data.code, 'need_name');
	assert.equal((await call(env, 'carol@labcrafter.test', 'name', { name: 'Ada L' })).status, 409, 'a student\'s name is taken');
	assert.equal((await call(env, 'carol@labcrafter.test', 'name', { name: 'Carol LC' })).status, 200);
	assert.equal((await call(env, 'carol@labcrafter.test', 'vote', { poll: p0.id, choice: 'o:pause' })).status, 200);
	assert.equal((await call(env, 'carol@labcrafter.test', 'vote', { poll: p0.id, choice: 'o:not-yet' })).status, 200);
	const ada = await call(env, 'ada@student.test', 'vote', { poll: p0.id, other: { title: 'Lower stirring speed instead', text: 'Keeps mixing.' } });
	assert.equal(ada.status, 200);
	const s = ada.data.poll.suggestions[0];
	assert.equal(s.title, 'Lower stirring speed instead');
	assert.equal(s.by, 'Ada L');
	// The same title again is the same suggestion.
	await call(env, 'hello@amybo.org', 'vote', { poll: p0.id, other: { title: 'lower stirring speed, instead' } });
	assert.equal((await call(env, 'eve@elsewhere.test', 'name', { name: 'x' })).status, 409, 'Remote name kept');
	await call(env, 'eve@elsewhere.test', 'vote', { poll: p0.id, choice: `s:${s.id}` });
	assert.equal((await call(env, 'eve@elsewhere.test', 'vote', { poll: p0.id, choice: 'o:made-up' })).status, 400);
	const r = (await poll(env, 'ada@student.test')).data.poll;
	assert.equal(r.suggestions.length, 1);
	assert.deepEqual(r.results.total, { owner: 2, viewer: 2 });
	assert.deepEqual(r.results.owner, { [`s:${s.id}`]: 2 });
	assert.deepEqual(r.results.viewer, { 'o:not-yet': 1, [`s:${s.id}`]: 1 });
	assert.equal(r.myChoice, `s:${s.id}`);
});

test('only the admin closes the vote; closed means no more votes', async () => {
	const env = setup();
	const id = (await poll(env, 'ada@student.test')).data.poll.id;
	assert.equal((await call(env, 'ada@student.test', 'poll', { poll: id, status: 'closed' })).status, 403);
	const c = await call(env, 'hello@amybo.org', 'poll', { poll: id, status: 'closed', forumTopic: 'https://forum.amybo.org/t/x/166' });
	assert.equal(c.data.poll.status, 'closed');
	assert.equal(c.data.poll.forumTopic, 166);
	assert.equal((await call(env, 'ada@student.test', 'vote', { poll: id, choice: 'o:pause' })).status, 409);
	assert.notEqual((await poll(env, 'carol@labcrafter.test')).data.poll.results, null, 'results shown to all once closed');
});

test('saved views: authors write only their own; cross-site writes refused', async () => {
	const env = setup();
	const me = (await call(env, 'ada@student.test', 'me')).data;
	assert.equal((await call(env, 'ada@student.test', `docs/views/${me.id}`, { items: [{ id: 'v1', name: 'Mine' }] }, 'PUT')).status, 200);
	assert.equal((await call(env, 'ada@student.test', 'docs/views/umartin', { items: [] }, 'PUT')).status, 403);
	const views = (await call(env, 'carol@labcrafter.test', 'docs/views')).data.docs;
	assert.ok(views.some((d) => d.id === 'umartin' && d.data.items.length === 3), 'Martin\'s ported views');
	assert.ok(views.some((d) => d.id === me.id));
	const stories = (await call(env, 'carol@labcrafter.test', 'docs/stories')).data.docs;
	assert.equal(stories.find((d) => d.id === 'umartin').data.items[0].steps.length, 4);
	const request = new Request(`${BASE}/api/dsp/vote`, { method: 'POST', headers: { cookie: 'dsp_dev_email=ada@student.test', 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' });
	assert.equal((await server.dspApi({ env, request, data: {} })).status, 403);
	const names = (await call(env, 'carol@labcrafter.test', `profiles?ids=umartin,${me.id}`)).data;
	assert.deepEqual(names, { umartin: { name: 'Martin' }, [me.id]: { name: 'Ada L' } });
});

test('outside local development the dev cookie is ignored', async () => {
	const env = setup({ DEV_MODE: undefined });
	const request = new Request('https://amybo.org/api/dsp/me', { headers: { cookie: 'dsp_dev_email=hello@amybo.org' } });
	const res = await server.dspApi({ env, request, data: {} });
	const body = await res.json(); assert.equal(body.id ?? body.data?.id, '');
	const write = new Request('https://amybo.org/api/dsp/vote', { method: 'POST', headers: { cookie: 'dsp_dev_email=hello@amybo.org', 'content-type': 'application/json', origin: 'https://amybo.org' }, body: '{}' });
	assert.equal((await server.dspApi({ env, request: write, data: {} })).status, 401);
});

test('ranking polls: orders checked, Other added in place, Borda points split by role', async () => {
	const env = setup();
	env.DB.raw.exec(`INSERT INTO dsp_polls (id, exp, owner_id, question, hypothesis, options, created_at, kind) VALUES ('prank', 'glas26dec', 'umartin', 'Why no growth?', 'h', '[{"key":"floc","label":"Floc"},{"key":"ph","label":"pH"},{"key":"ros","label":"ROS"}]', 'x', 'rank')`);
	const rank = (who) => call(env, who, 'poll?exp=glas26dec&owner=Martin&kind=rank');
	assert.equal((await rank('ada@student.test')).data.poll.kind, 'rank');
	assert.equal((await poll(env, 'ada@student.test')).data.poll.kind, 'pick', 'the pick poll is still the default');
	const id = 'prank';
	assert.equal((await call(env, 'ada@student.test', 'vote', { poll: id, ranking: ['o:ph', 'o:ph'] })).status, 400);
	assert.equal((await call(env, 'ada@student.test', 'vote', { poll: id, ranking: ['o:nope'] })).status, 400);
	assert.equal((await call(env, 'ada@student.test', 'vote', { poll: id, ranking: [] })).status, 400);
	const a = await call(env, 'ada@student.test', 'vote', { poll: id, ranking: ['o:ph', 'o:floc'], other: { title: 'Too little light' }, otherAt: 1 });
	assert.equal(a.status, 200);
	const sid = a.data.poll.suggestions[0].id;
	assert.deepEqual(a.data.poll.myChoice, ['o:ph', `s:${sid}`, 'o:floc']);
	await call(env, 'carol@labcrafter.test', 'name', { name: 'Carol' });
	assert.equal((await call(env, 'carol@labcrafter.test', 'vote', { poll: id, ranking: ['o:floc', 'o:ros', 'o:ph', `s:${sid}`] })).status, 200);
	const r = (await rank('ada@student.test')).data.poll.results;
	assert.deepEqual(r.owner['o:ph'], { points: 3, first: 1, ranked: 1 });
	assert.deepEqual(r.viewer['o:floc'], { points: 4, first: 1, ranked: 1 });
	assert.deepEqual([r.total.owner, r.total.viewer], [1, 1]);
	// Removing a suggestion takes it out of every order.
	await call(env, 'hello@amybo.org', 'poll', { poll: id, removeSuggestion: sid });
	assert.deepEqual((await rank('ada@student.test')).data.poll.myChoice, ['o:ph', 'o:floc']);
	assert.deepEqual(core.splitRanking('o:a,s:b,bad,o:c'), ['o:a', 's:b', 'o:c']);
});

test('write-ups: one document per author, only the author may save it', async () => {
	const env = setup();
	const me = (await call(env, 'ada@student.test', 'me')).data;
	const doc = { items: [{ id: 'w1', exp: 'glas26dec', title: 'Mine', sections: [], details: {} }] };
	assert.equal((await call(env, 'ada@student.test', `docs/writeups/${me.id}`, doc, 'PUT')).status, 200);
	assert.equal((await call(env, 'ada@student.test', 'docs/writeups/umartin', doc, 'PUT')).status, 403);
	const all = (await call(env, 'carol@labcrafter.test', 'docs/writeups')).data.docs;
	assert.equal(all.find((d) => d.id === me.id).data.items[0].title, 'Mine');
	const big = { items: [{ id: 'w1', body: 'x'.repeat(300000) }] };
	assert.equal((await call(env, 'ada@student.test', `docs/writeups/${me.id}`, big, 'PUT')).status, 413);
});

test('media: allowed names only, whole files and byte ranges', async () => {
	const bytes = new TextEncoder().encode('0123456789');
	const store = { 'dsp/media/clip.mp4': bytes };
	const DSP_DATA = {
		async head(k) { return store[k] ? { size: store[k].length } : null; },
		async get(k, o) { const b = store[k]; if (!b) return null; const s = o?.range ? b.slice(o.range.offset, o.range.offset + o.range.length) : b; return { body: s, httpEtag: '"e"' }; },
	};
	const env = setup({ DSP_DATA });
	const get = async (path, range) => {
		const headers = { cookie: 'dsp_dev_email=carol@labcrafter.test' };
		if (range) headers.range = range;
		return server.dspApi({ env, request: new Request(`${BASE}/api/dsp/${path}`, { headers }), data: {} });
	};
	const whole = await get('media/clip.mp4');
	assert.equal(whole.status, 200);
	assert.equal(whole.headers.get('content-type'), 'video/mp4');
	assert.equal(await whole.text(), '0123456789');
	const part = await get('media/clip.mp4', 'bytes=2-5');
	assert.equal(part.status, 206);
	assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
	assert.equal(await part.text(), '2345');
	assert.equal((await get('media/clip.mp4', 'bytes=-3')).headers.get('content-range'), 'bytes 7-9/10');
	assert.equal((await get('media/clip.mp4', 'bytes=20-')).status, 416);
	assert.equal((await get('media/../secret.mp4')).status, 404);
	assert.equal((await get('media/run.exe')).status, 404);
	assert.equal((await get('media/missing.png')).status, 404);
});

test('editing: write-up saves keep versions; poll text and options editable by the owner only', async () => {
	const env = setup();
	const doc = (t) => ({ items: [{ id: 'w1', exp: 'glas26dec', title: t, sections: [], details: {} }] });
	await call(env, 'hello@amybo.org', 'docs/writeups/umartin', doc('One'), 'PUT');
	await call(env, 'hello@amybo.org', 'docs/writeups/umartin', doc('Two'), 'PUT');
	const v = (await call(env, 'hello@amybo.org', 'versions?kind=writeups&ref=umartin')).data.versions;
	assert.equal(v.length, 1);
	assert.equal((await call(env, 'hello@amybo.org', `version?id=${v[0].id}`)).data.data.items[0].title, 'One');
	assert.equal((await call(env, 'ada@student.test', 'versions?kind=writeups&ref=umartin')).status, 403);
	const p = (await poll(env, 'hello@amybo.org')).data.poll;
	await call(env, 'ada@student.test', 'vote', { poll: p.id, choice: 'o:no' });
	await call(env, 'carol@labcrafter.test', 'name', { name: 'Carol' });
	await call(env, 'carol@labcrafter.test', 'vote', { poll: p.id, choice: 'o:pause' });
	assert.equal((await call(env, 'ada@student.test', 'poll', { poll: p.id, question: 'Mine now?' })).status, 403);
	const opts = [{ key: 'pause', label: 'Pause stirring [when]' }, { key: '', label: 'Terminate [when]' }];
	const r = await call(env, 'hello@amybo.org', 'poll', { poll: p.id, question: 'What next?', hypothesis: 'Choose.', options: opts });
	assert.equal(r.status, 200);
	assert.equal(r.data.poll.question, 'What next?');
	assert.deepEqual(r.data.poll.options.map((o) => o.key), ['pause', 'terminate-when']);
	assert.equal(r.data.poll.voters, 1, 'the vote for a removed option goes; the kept one stays');
	assert.equal((await call(env, 'hello@amybo.org', 'poll', { poll: p.id, options: [] })).status, 400);
	const pv = (await call(env, 'hello@amybo.org', `versions?kind=poll&ref=${p.id}`)).data.versions;
	assert.equal((await call(env, 'hello@amybo.org', `version?id=${pv[0].id}`)).data.data.options.length, 4);
});

test('media uploads: the organiser only, allowed names; dev sign-in link only in local development', async () => {
	const store = {};
	const DSP_DATA = { async put(k, b) { store[k] = b; }, async list() { return { objects: Object.keys(store).map((k) => ({ key: k, size: store[k].byteLength })), truncated: false }; } };
	const env = setup({ DSP_DATA });
	const put = (who, name) => server.dspApi({ env, data: {}, request: new Request(`${BASE}/api/dsp/media/${name}`, { method: 'PUT', body: new Uint8Array([1, 2, 3]), headers: { cookie: `dsp_dev_email=${who}`, origin: BASE } }) });
	assert.equal((await put('ada@student.test', 'a.png')).status, 403);
	assert.equal((await put('hello@amybo.org', 'a.exe')).status, 400);
	assert.equal((await put('hello@amybo.org', 'Floc-photo.PNG')).status, 200);
	assert.deepEqual((await call(env, 'ada@student.test', 'media-list')).data.files, [{ name: 'floc-photo.png', size: 3 }]);
	const page = (e, url) => server.dspPage({ env: { ...e, ASSETS: { fetch: async () => new Response('<!--DSP_ROUTE-->') } }, request: new Request(url), data: {} });
	const dev = await page(env, `${BASE}/dsp/dev-login?as=martin`);
	assert.equal(dev.status, 302);
	assert.match(dev.headers.get('set-cookie'), /^dsp_dev_email=hello@amybo\.org;/);
	assert.equal(dev.headers.get('location'), '/DSP/GLAS26DEC/Martin');
	assert.equal((await page({ ...env, DEV_MODE: undefined }, `${BASE}/dsp/dev-login?as=martin`)).status, 404);
	assert.equal((await page(env, 'https://amybo.org/dsp/dev-login?as=martin')).status, 404);
	assert.equal((await page(env, `${BASE}/dsp/dev-login?as=martin&to=https://evil.example/`)).headers.get('location'), '/DSP/GLAS26DEC/Martin');
});

test('named views: /DSP/<EXPERIMENT>/<view name>, reserved names and clashes refused', async () => {
	const env = setup();
	const ada = (await call(env, 'ada@student.test', 'me')).data;
	const item = (view, extra = {}) => ({ id: 'w' + view, exp: 'glas26dec', view, title: view, sections: [{ id: 's1', kind: 'text', title: 'Summary', body: '{{summary}}' }], details: {}, ...extra });
	const put = (who, id, items) => call(env, who, `docs/writeups/${id}`, { items }, 'PUT');
	// Saved with the name cleaned; the link finds it (any case) and says whose it is.
	assert.equal((await put('ada@student.test', ada.id, [item('  Stirring   faults ')])).status, 200);
	const saved = (await call(env, 'carol@labcrafter.test', 'docs/writeups')).data.docs.find((d) => d.id === ada.id).data.items[0];
	assert.equal(saved.view, 'Stirring faults');
	const found = (await call(env, 'carol@labcrafter.test', 'me?exp=GLAS26DEC&owner=stirring%20FAULTS')).data;
	assert.deepEqual([found.ownerId, found.view, found.ownerError], [ada.id, 'Stirring faults', null]);
	// A person's name still finds the person; an unknown name is still not found.
	assert.equal((await call(env, 'carol@labcrafter.test', 'me?exp=GLAS26DEC&owner=Martin')).data.ownerId, 'umartin');
	assert.match((await call(env, 'carol@labcrafter.test', 'me?exp=GLAS26DEC&owner=Nobody')).data.ownerError, /Nobody/);
	// Reserved names, people's names, another author's view of the same experiment, and two of your own: refused.
	assert.equal((await put('ada@student.test', ada.id, [item('Summary')])).data.code, 'name_reserved');
	assert.equal((await put('ada@student.test', ada.id, [item('martin')])).status, 409);
	assert.equal((await put('ada@student.test', ada.id, [item('Eve O')])).status, 409, 'a Remote public name');
	assert.equal((await put('ada@student.test', ada.id, [item('Pairs'), item('pairs', { id: 'w2' })])).status, 409);
	await call(env, 'carol@labcrafter.test', 'name', { name: 'Carol' });
	const carol = (await call(env, 'carol@labcrafter.test', 'me')).data;
	const clash = await put('carol@labcrafter.test', carol.id, [item('STIRRING FAULTS')]);
	assert.deepEqual([clash.status, clash.data.code], [409, 'name_taken']);
	// The same name for another experiment is fine; so is the author saving their own view again, beside their write-up.
	assert.equal((await put('carol@labcrafter.test', carol.id, [item('Stirring faults', { exp: 'demo-experiment' })])).status, 200);
	assert.equal((await put('ada@student.test', ada.id, [item('Stirring faults', { title: 'Changed' }), { id: 'wmain', exp: 'glas26dec', title: 'My write-up', sections: [], details: {} }])).status, 200);
	// A public name may not take a view's name either.
	assert.equal((await call(env, 'dan@labcrafter.test', 'name', { name: 'Stirring Faults' })).status, 409);
	assert.equal((await call(env, 'dan@labcrafter.test', 'name', { name: 'Dan' })).status, 200);
	// A view has no vote or ranking of its own.
	assert.equal((await call(env, 'carol@labcrafter.test', 'poll?exp=glas26dec&owner=Stirring%20faults')).status, 404);
	assert.throws(() => core.checkViewName('a'), /2 to 24/);
	assert.equal(core.checkViewName('My view').key, 'my view');
});

test('the experiments page and an experiment\'s page open the report builder; write-ups and views stay', async () => {
	const env = setup();
	const pages = { '/dsp/writeup.html': '<html><head><!--DSP_ROUTE--></head></html>', '/dsp/lab/index.html': '<head><!--DSP_LAB--></head>', '/dsp/': '<title>DSP explorer</title>' };
	env.ASSETS = { fetch: async (r) => { const p = new URL(typeof r === 'string' ? r : r.url).pathname; return p in pages ? new Response(pages[p]) : new Response('no', { status: 404 }); } };
	const res = (path, who = 'ada@student.test') => server.dspPage({ env, request: new Request(`${BASE}${path}`, { headers: { cookie: `dsp_dev_email=${who}` } }), data: {} });
	const get = async (path, who) => (await res(path, who)).text();
	// /DSP and /DSP/ (any case): the experiments page, signed in or out; an old explorer link there goes on to /dsp/explorer.
	for (const p of ['/DSP', '/DSP/', '/dsp/', '/Dsp']) assert.match(await get(p), /window\.DSP_LAB=\{"mode":"api","name":null\}/, p);
	assert.match(await get('/DSP/', 'none'), /"mode":"api"/);
	assert.match(await get('/DSP/'), /location\.replace\("\/dsp\/explorer"/);
	// The explorer itself, at its own address.
	assert.match(await get('/dsp/explorer'), /DSP explorer/);
	// /DSP/<EXPERIMENT>: the report builder with that experiment chosen, signed out too.
	assert.match(await get('/DSP/GLAS26DEC'), /window\.DSP_LAB=\{"mode":"api","name":null,"exp":"glas26dec"\}/);
	assert.match(await get('/DSP/GLAS26DEC', 'none'), /"exp":"glas26dec"/);
	assert.doesNotMatch(await get('/DSP/GLAS26DEC'), /explorer/);
	// A person's write-up, a saved view and a detail page are unchanged.
	assert.match(await get('/DSP/GLAS26DEC/Martin'), /"owner":"Martin","detail":null,"start":false/);
	assert.match(await get('/DSP/GLAS26DEC/Martin', 'none'), /"owner":"Martin"/);
	assert.match(await get('/DSP/GLAS26DEC/Martin/heater'), /"detail":"heater"/);
	const ada = (await call(env, 'ada@student.test', 'me')).data;
	await call(env, 'ada@student.test', `docs/writeups/${ada.id}`, { items: [{ id: 'wv', exp: 'glas26dec', view: 'Stirring faults', title: 'S', sections: [], details: {} }] }, 'PUT');
	assert.match(await get('/DSP/GLAS26DEC/Stirring%20faults'), /"owner":"Stirring faults"/);
	// A saved report of that name opens in the report builder at /DSP/<EXPERIMENT>/<name>; an unknown name is the write-up page.
	const carol = (await call(env, 'carol@labcrafter.test', 'me')).data;
	await call(env, 'carol@labcrafter.test', 'name', { name: 'Carol' });
	const put = await call(env, 'carol@labcrafter.test', `lab/docs/reports/${carol.id}`, { items: [{ name: 'Night OD', report: { runs: [{ id: 'mn01/glas26dec' }] }, updatedAt: 1 }] }, 'PUT');
	assert.equal(put.status, 200, JSON.stringify(put.data));
	assert.match(await get('/DSP/GLAS26DEC/night%20od', 'none'), /window\.DSP_LAB=\{"mode":"api","name":"night od","exp":"glas26dec"\}/);
	assert.match(await get('/DSP/GLAS26DEC/Nobody'), /"owner":"Nobody"/);
	// A new report may not take a person's name or a saved view's name (those links show the write-up or the view).
	for (const name of ['Martin', 'stirring faults', 'Summary']) {
		const r = await call(env, 'carol@labcrafter.test', `lab/docs/reports/${carol.id}`, { items: [{ name: 'Night OD', report: { runs: [] }, updatedAt: 1 }, { name, report: { runs: [] }, updatedAt: 1 }] }, 'PUT');
		assert.deepEqual([r.status, r.data.code], [409, 'name_taken'], name);
	}
	// Nor may a public name take a saved report's name.
	assert.equal((await call(env, 'dan@labcrafter.test', 'name', { name: 'Night OD' })).status, 409);
	// Not a page: other methods, files beside the pages.
	assert.equal(await server.dspPage({ env, request: new Request(`${BASE}/dsp/amybo.js`), data: {} }), null);
	assert.equal(await server.dspPage({ env, request: new Request(`${BASE}/dsp/img/x`), data: {} }), null);
});

test('model pages are served in a sandbox of their own', async () => {
	const store = { 'dsp/media/od-geometry.html': new TextEncoder().encode('<html></html>') };
	const DSP_DATA = { async get(k) { return store[k] ? { body: store[k], httpEtag: '"e"' } : null; }, async head(k) { return store[k] ? { size: store[k].length } : null; } };
	const env = setup({ DSP_DATA });
	const res = await server.dspApi({ env, request: new Request(`${BASE}/api/dsp/media/od-geometry.html`, { headers: { cookie: 'dsp_dev_email=ada@student.test' } }), data: {} });
	assert.equal(res.status, 200);
	assert.match(res.headers.get('content-security-policy'), /sandbox allow-scripts/);
});

// The page helpers in public/dsp/lib.js, run as the browser runs them.
const lib = await (async () => {
	const { runInNewContext } = await import('node:vm');
	const ctx = {};
	runInNewContext(readFileSync(new URL('../public/dsp/lib.js', import.meta.url), 'utf8'), ctx);
	// Results copied into this realm, so deepEqual compares values, not the other context's Array and Object.
	return Object.fromEntries(Object.entries(ctx.DSP_LIB).map(([k, f]) => [k, (...a) => { const v = f(...a); return v === undefined ? v : JSON.parse(JSON.stringify(v)); }]));
})();
const near = (a, b) => a.every((x, i) => Math.abs(x - b[i]) < 1e-9);

test('zoom: ranges kept inside the data, zoom about a point, pinch keeps the values under the fingers', () => {
	const full = [0, 100];
	assert.deepEqual(lib.clampRange([-10, 20], full, 1), [0, 30]);
	assert.deepEqual(lib.clampRange([90, 120], full, 1), [70, 100]);
	assert.deepEqual(lib.clampRange([-5, 200], full, 1), [0, 100]);
	assert.deepEqual(lib.clampRange([50, 50.1], full, 2), [49.05, 51.05]);
	assert.ok(lib.isFull([0, 100], full) && !lib.isFull([0, 99], full) && lib.isFull(null, full));
	assert.ok(near(lib.zoomAt([0, 100], full, 25, 0.5), [12.5, 62.5]), 'zoom in about 25: 25 stays a quarter of the way across');
	assert.deepEqual(lib.zoomAt([40, 60], full, null, 2), [30, 70]);
	assert.deepEqual(lib.zoomAt([0, 80], full, 40, 4), [0, 100], 'zooming out past everything shows everything');
	assert.deepEqual(lib.panBy([10, 20], full, -15), [0, 10]);
	// Fingers at 100 and 200 px of 400 over 0 to 10 h (2.5 h and 5 h) spread to 50 and 250 px: 2.5 h stays at 50 px.
	const r = lib.pinchRange([0, 10], full, [100, 200], [50, 250], 400, 0.1);
	assert.ok(near(r, [1.875, 6.875]));
	assert.ok(Math.abs(r[0] + (50 / 400) * (r[1] - r[0]) - 2.5) < 1e-9);
	assert.deepEqual(lib.pinchRange([40, 60], full, [100, 300], [150, 250], 400, 0.1), [30, 70], 'pinching in zooms out');
	assert.deepEqual(lib.pinchRange([40, 60], full, [190, 200], [290, 300], 400, 0.1), [35, 55], 'fingers close together: a sideways move pans');
	assert.equal(lib.marqueeMode(2, 3), null);
	assert.equal(lib.marqueeMode(200, 15), 'x');
	assert.equal(lib.marqueeMode(300, 90), 'x', 'essentially sideways: time only, full height');
	assert.equal(lib.marqueeMode(120, 80), 'xy');
});

test('ranking by dragging: moves and drop positions', () => {
	assert.deepEqual(lib.moveItem(['a', 'b', 'c', 'd'], 0, 2), ['b', 'c', 'a', 'd']);
	assert.deepEqual(lib.moveItem(['a', 'b', 'c', 'd'], 3, 0), ['d', 'a', 'b', 'c']);
	assert.deepEqual(lib.moveItem(['a', 'b'], 1, 9), ['a', 'b']);
	assert.equal(lib.dropIndex([10, 30, 50], 5), 0);
	assert.equal(lib.dropIndex([10, 30, 50], 40), 2);
	assert.equal(lib.dropIndex([10, 30, 50], 99), 3);
});

test('lighter text: lead sentences and bold leads, never cutting a link', () => {
	const p = 'Four days in, there is no sign of growth. These are the reasons I can think of. [More on each. Really.](detail:nogrowth) And a fourth sentence that is long enough to be worth folding away.';
	const r = lib.splitLead(p);
	assert.equal(r.lead, 'Four days in, there is no sign of growth. These are the reasons I can think of.');
	assert.equal(r.lead + ' ' + r.rest, p, 'nothing lost');
	assert.equal(lib.splitLead('One sentence only.').rest, '');
	assert.equal(lib.splitLead('Short. Two. Three.').rest, '', 'a short remainder is not folded');
	assert.equal(lib.splitLead('See e.g. the floc. It is white. And then there is a much longer third sentence to fold here.').lead, 'See e.g. the floc. It is white.');
	assert.deepEqual(lib.boldLead('**The white floc.** AM001 formed a white floc.'), { head: 'The white floc.', rest: 'AM001 formed a white floc.' });
	assert.equal(lib.boldLead('No bold here'), null);
});

test('the starting page: summary from the Pioreactor data, and filtered log entries', () => {
	const t = Array.from({ length: 1000 }, (_, i) => 600 + i * 5);
	const D = {
		experiment: 'EXP1', label: 'EXP1', unit: 'mn01', t0: '2026-12-04T13:00:00Z', angles: [45, 90, 135],
		od: { t, 45: t.map((_, i) => (i < 360 ? 0.04 : 0.05)), 90: t.map(() => 0.1), 135: t.map(() => 0.2) },
		gr: { t, v: t.map(() => 0.01) }, temp: { t, v: t.map((_, i) => 29 + (i % 2)) },
		electrolysis: [[700, 820, 2.5], [940, 1060, 5]], sparge: [[1000, 1060]],
		log: [
			{ t: -60, src: 'MC', cat: 'critical', msg: 'A lab note: not part of the summary' },
			{ t: 650, src: 'remote', cat: 'critical', msg: 'Ada (remote): started temperature automation (target temperature 29.5)' },
			{ t: 660, src: 'app', task: 'stirring', cat: 'job', msg: 'Started.' },
			{ t: 3700, src: 'app', task: 'stirring', cat: 'fault', msg: 'Stirring RPM is 0' },
		],
	};
	const s = lib.summarise(D, { created: '2026-12-04T12:50:00Z' });
	assert.equal(s.unit, 'MN01');
	assert.equal(s.readings, 1000);
	assert.equal(s.every, 5);
	assert.equal(s.firstOD, '2026-12-04T13:10:00.000Z');
	assert.deepEqual([s.odStart, s.odEnd], [0.04, 0.05]);
	assert.deepEqual(s.powers, [2.5, 5]);
	assert.deepEqual([s.electrolysis, s.onLen, s.offLen, s.sparges], [2, 120, 120, 1]);
	assert.deepEqual(s.settings.map((x) => x.msg), ['Ada (remote): started temperature automation (target temperature 29.5)'], 'lab notes left out');
	assert.deepEqual(s.jobs, ['stirring']);
	assert.equal(s.faults, 1);
	const spec = lib.parseLogSpec('cats=critical,fault from=0 to=2 has=stirring_rpm');
	assert.deepEqual(spec, { cats: ['critical', 'fault'], from: 0, to: 2, has: 'stirring rpm' });
	assert.equal(lib.logSpecText(spec), 'cats=critical,fault from=0 to=2 has=stirring_rpm');
	assert.deepEqual(lib.filterLog(D.log, spec).map((e) => e.t), [3700]);
	assert.deepEqual(lib.filterLog(D.log, { cats: ['critical'] }).map((e) => e.t), [-60, 650]);
	assert.deepEqual(lib.filterLog(D.log, { from: 0, to: 0.1 }).map((e) => e.t), []); assert.deepEqual(lib.filterLog(D.log, { from: 0, to: 0.5 }).map((e) => e.t), [650, 660]);
	assert.equal(lib.filterLog(D.log, {}).length, 4);
});
