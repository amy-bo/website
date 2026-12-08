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
	assert.equal((await call(env, 'none', 'me')).status, 401);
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
	assert.equal((await server.dspApi({ env, request, data: {} })).status, 401);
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
