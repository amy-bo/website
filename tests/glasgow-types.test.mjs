// Live lecture polling: "put in order", "tap the picture", number questions shown as a scale, re-asks ("before and
// after") and pictures, against the real src/glasgow/ code on an in-memory SQLite stand-in for D1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { d1 } from './helpers/d1.mjs';

register('./helpers/ts-resolve.mjs', import.meta.url);
const db = await import('../src/glasgow/db.ts');
const aud = await import('../src/glasgow/audience.ts');
const { checkQuestion, publicQuestion, checkImage } = await import('../src/glasgow/questions.ts');
const { kendallDistance, checkAnswer, orderResults, snapshotCounts } = await import('../src/glasgow/core.ts');

const TOKEN = 'unit-presenter';
const SET = 'why-2026';
const dev = (n) => `device-${String(n).padStart(12, '0')}`;
const ORDER = { type: 'order', prompt: 'Order these by protein per hectare', items: ['Beef', 'Soy', 'Spirulina', 'Bacteria'], correct: ['Bacteria', 'Spirulina', 'Soy', 'Beef'] };
const TAP = { type: 'tap', prompt: 'Which part is the sparger?', image: '/api/glasgow/image/abcdefghijklmnopqrst.png', alt: 'The reactor',
	regions: [{ label: 'Pump', rect: [0, 0, 0.5, 1] }, { color: '#ff0000', points: [[0.5, 0], [1, 0], [1, 1]] }], correct: 'B' };
const SCALE = { type: 'number', prompt: 'How sure are you?', scale: { min: 1, max: 5, labels: ['Not at all', 'Completely'] } };

async function setup(defs = {}) {
	const DB = d1();
	const env = { DB, GLASGOW_PRESENTER_TOKEN: TOKEN, TOKEN_SECRET: 'unit' };
	await db.ensureSchema(DB);
	for (const [id, def] of Object.entries(defs)) assert.equal((await put(env, id, def)).status, 200, id);
	return env;
}
async function call(env, fn, method, path, body, { token = TOKEN, extra = [] } = {}) {
	const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.9', ...(token ? { 'x-presenter-token': token } : {}) };
	const req = new Request('https://amybo.org/api/glasgow' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	const res = await fn(env, req, ...extra);
	return { status: res.status, data: await res.json() };
}
const put = (env, id, def) => call(env, db.putQuestion, 'PUT', `/questions/${id}`, { set: SET, ...def }, { extra: [id] });
const open = (env, q) => call(env, db.postCurrent, 'POST', '/current', { set: SET, q });
const answer = (env, q, value, n, team) => call(env, db.postAnswer, 'POST', '/answer', { set: SET, q, value, device: dev(n), ...(team ? { team } : {}) }, { token: null });
const results = (env, q, { token = null, compare = false } = {}) =>
	call(env, (e, r) => db.getResults(e, SET, q, r), 'GET', `/results?q=${q}${compare ? '&compare=1' : ''}`, undefined, { token });
const state = (env) => call(env, (e) => db.getState(e, SET), 'GET', '/state');
const tick = () => new Promise((r) => setTimeout(r, 5));

test('order: checked strictly; correct may be indices or the items, and stays off the phones', async () => {
	const ok = checkQuestion('o1', ORDER);
	assert.equal(ok.ok, true);
	assert.deepEqual(ok.question.correct, [3, 2, 1, 0]);
	assert.deepEqual(checkQuestion('o1', { ...ORDER, correct: [3, 2, 1, 0] }).question.correct, [3, 2, 1, 0]);
	assert.ok(!('correct' in publicQuestion(ok.question)));
	for (const bad of [{ items: ['a', 'b'] }, { items: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] }, { items: ['a', 'A', 'b'] }, { items: ['a', '', 'b'] },
		{ correct: [0, 1, 2] }, { correct: [0, 0, 1, 2] }, { correct: ['Beef', 'Soy', 'Spirulina', 'Nope'] }, { correct: 'Beef' }])
		assert.equal(checkQuestion('o1', { ...ORDER, ...bad }).ok, false, JSON.stringify(bad));
	const q = ok.question;
	assert.deepEqual(checkAnswer(q, [3, 1, 0, 2]), { ok: true, num: null, text: '[3,1,0,2]' });
	for (const bad of [[0, 1, 2], [0, 1, 2, 2], [0, 1, 2, 4], '0,1,2,3', null, [0, 1, 2, 3.5]]) assert.equal(checkAnswer(q, bad).ok, false, JSON.stringify(bad));
	const env = await setup({ o1: ORDER });
	const s = await state(env);
	const pub = s.data.questions.find((x) => x.id === 'o1');
	assert.deepEqual(pub.items, ORDER.items);
	assert.ok(!('correct' in pub), '/state never carries the correct order');
	const r = await put(env, 'o1', ORDER);
	assert.deepEqual(r.data.correct, [3, 2, 1, 0], 'the presenter sees it back');
	assert.ok(!('correct' in r.data.question));
});

test('Kendall tau distance: swaps between two orders', () => {
	assert.equal(kendallDistance([0, 1, 2, 3], [0, 1, 2, 3]), 0);
	assert.equal(kendallDistance([1, 0, 2, 3], [0, 1, 2, 3]), 1);
	assert.equal(kendallDistance([3, 2, 1, 0], [0, 1, 2, 3]), 6);
	assert.equal(kendallDistance([2, 0, 1], [0, 1, 2]), 2);
	assert.equal(kendallDistance([0, 2, 1], [1, 0, 2]), kendallDistance([1, 0, 2], [0, 2, 1]), 'symmetric');
});

test('order: one answer per phone, changeable; results with mean rank; scores only for the presenter', async () => {
	const env = await setup({ o1: ORDER });
	assert.equal((await answer(env, 'o1', [0, 1, 2, 3], 1)).status, 409, 'not open yet');
	await open(env, 'o1');
	const a = await answer(env, 'o1', [0, 1, 2, 3], 1, 'Red');
	assert.deepEqual([a.status, a.data.value], [200, [0, 1, 2, 3]]);
	await tick(); await answer(env, 'o1', [3, 2, 0, 1], 2, 'Blue');      // distance 1, earlier
	await tick(); await answer(env, 'o1', [2, 3, 1, 0], 3);              // distance 1, later
	await tick(); assert.equal((await answer(env, 'o1', [3, 2, 1, 0], 1, 'Red')).status, 200, 'phone 1 changes to the right order');
	assert.equal((await answer(env, 'o1', [0, 1, 2], 4)).status, 400);
	const pub = await results(env, 'o1');
	assert.equal(pub.status, 200);
	assert.equal(pub.data.type, 'order');
	assert.equal(pub.data.count, 3);
	assert.deepEqual(pub.data.items, ORDER.items);
	assert.deepEqual(pub.data.answers.map((x) => x.order), [[3, 2, 0, 1], [2, 3, 1, 0], [3, 2, 1, 0]], 'oldest first, the change counts at its new time');
	assert.deepEqual(pub.data.answers.map((x) => x.team ?? null), ['Blue', null, 'Red']);
	assert.ok(pub.data.answers.every((x) => typeof x.at === 'string' && typeof x.id === 'number'));
	// Beef: ranks 3,4,4 → 3.667; Soy: 4,3,3 → 3.333; Spirulina: 2,1,2 → 1.667; Bacteria: 1,2,1 → 1.333
	assert.deepEqual(pub.data.meanRank, [3.667, 3.333, 1.667, 1.333]);
	assert.deepEqual(pub.data.ranking, [3, 2, 1, 0]);
	for (const k of ['correct', 'scores', 'winner']) assert.ok(!(k in pub.data), `${k} is presenter-only`);
	assert.ok(!JSON.stringify(pub.data).includes('device-'));
	const wrong = await results(env, 'o1', { token: 'nope' });
	assert.ok(!('scores' in wrong.data), 'a wrong token is no token');
	const p = await results(env, 'o1', { token: TOKEN });
	assert.deepEqual(p.data.correct, [3, 2, 1, 0]);
	assert.equal(p.data.maxDistance, 6);
	assert.deepEqual(p.data.scores.map((x) => [x.distance, x.team ?? null]), [[0, 'Red'], [1, 'Blue'], [1, null]], 'closest first, earliest on ties');
	assert.deepEqual(p.data.winner.order, [3, 2, 1, 0]);
	// No correct order set: no scores even for the presenter.
	await put(env, 'o2', { ...ORDER, correct: undefined });
	assert.ok(!('scores' in (await results(env, 'o2', { token: TOKEN })).data));
	assert.deepEqual(orderResults(checkQuestion('x', ORDER).question, []).ranking, []);
});

test('tap: regions get letters and colours; answers by id or index; results like a choice; correct for the presenter only', async () => {
	const c = checkQuestion('t1', TAP);
	assert.equal(c.ok, true, c.error);
	assert.deepEqual(c.question.regions.map((r) => [r.id, r.label, r.color]), [['A', 'Pump', '#1C64F2'], ['B', 'B', '#FF0000']]);
	assert.deepEqual(c.question.correct, ['B']);
	assert.equal(checkQuestion('t1', { ...TAP, image: 'https://amybo.org/glasgow/x.png' }).question.image, '/glasgow/x.png');
	for (const bad of ['https://evil.example/x.png', '//evil.example/x.png', '/a/../b.png', 'javascript:alert(1)', '/a b.png', 42, '']) assert.equal(checkImage(bad), null, String(bad));
	for (const bad of [{ regions: [TAP.regions[0]] }, { regions: Array(7).fill(TAP.regions[0]) }, { regions: [{ rect: [0, 0, 1.2, 1] }, TAP.regions[1]] },
		{ regions: [{ rect: [0.6, 0, 0.5, 1] }, TAP.regions[1]] }, { regions: [{}, TAP.regions[1]] }, { regions: [{ points: [[0, 0], [1, 1]] }, TAP.regions[1]] },
		{ regions: [{ id: 'A', rect: [0, 0, 1, 1] }, { id: 'a', rect: [0, 0, 1, 1] }] }, { regions: [{ color: 'red', rect: [0, 0, 1, 1] }, TAP.regions[1]] },
		{ correct: 'C' }, { correct: [] }, { image: 'http://amybo.org/x.png' }])
		assert.equal(checkQuestion('t1', { ...TAP, ...bad }).ok, false, JSON.stringify(bad));
	const env = await setup({ t1: TAP });
	const pub = (await state(env)).data.questions.find((x) => x.id === 't1');
	assert.deepEqual([pub.image, pub.alt, pub.regions.length, 'correct' in pub], [TAP.image, 'The reactor', 2, false]);
	await open(env, 't1');
	assert.equal((await answer(env, 't1', 'A', 1, 'Red')).status, 200);
	await tick(); assert.equal((await answer(env, 't1', 1, 2)).status, 200);
	await tick(); assert.equal((await answer(env, 't1', 'b', 3, 'Blue')).status, 200);
	await tick(); await answer(env, 't1', 'B', 1, 'Red');               // phone 1 changes its mind
	for (const bad of ['C', 2, -1, null, '']) assert.equal((await answer(env, 't1', bad, 9)).status, 400, String(bad));
	const r = await results(env, 't1');
	assert.deepEqual([r.data.type, r.data.counts, r.data.count, r.data.options, r.data.colors], ['tap', [0, 3], 3, ['Pump', 'B'], ['#1C64F2', '#FF0000']]);
	assert.deepEqual(r.data.regions, [{ id: 'A', label: 'Pump', color: '#1C64F2' }, { id: 'B', label: 'B', color: '#FF0000' }]);
	assert.deepEqual(r.data.picks.map((p) => [p.region, p.team ?? null]), [['B', null], ['B', 'Blue'], ['B', 'Red']]);
	assert.ok(!('correct' in r.data) && r.data.picks.every((p) => !('correct' in p)));
	const p = await results(env, 't1', { token: TOKEN });
	assert.deepEqual(p.data.correct, ['B']);
	assert.equal(p.data.winner.team, undefined, 'the first right pick: phone 2, no team');
	assert.ok(p.data.picks.every((x) => x.correct === true));
	// Frozen tap polls may carry restored totals too.
	assert.deepEqual(snapshotCounts(c.question, '[4,5]'), [4, 5]);
	assert.equal(snapshotCounts(c.question, '[4,5,6]'), null);
});

test('number shown as a scale: stored as an ordinary number question with display "scale"; results are values', async () => {
	const c = checkQuestion('s1', SCALE);
	assert.equal(c.ok, true, c.error);
	const q = c.question;
	assert.deepEqual([q.min, q.max, q.step, q.scale, q.display, q.labels], [1, 5, 1, 'linear', 'scale', ['Not at all', 'Completely']]);
	assert.equal(checkQuestion('s1', { ...q }).ok, true, 'the stored form is accepted back as it is');
	assert.deepEqual(checkQuestion('s1', { ...q }).question, q);
	assert.equal(checkQuestion('s1', { type: 'number', prompt: 'x', scale: { min: 0, max: 10 } }).question.labels.join('|'), '|', 'labels optional');
	for (const bad of [{ scale: { min: 5, max: 1 } }, { scale: { min: 1, max: 5, labels: ['one'] } }, { scale: { min: 1, max: 5, labels: ['x'.repeat(41), 'y'] } }, { display: 'dial', min: 1, max: 5, step: 1 }])
		assert.equal(checkQuestion('s1', { type: 'number', prompt: 'x', ...bad }).ok, false, JSON.stringify(bad));
	const env = await setup({ s1: SCALE });
	const pub = (await state(env)).data.questions.find((x) => x.id === 's1');
	assert.deepEqual([pub.display, pub.labels, pub.scale], ['scale', ['Not at all', 'Completely'], 'linear']);
	await open(env, 's1');
	for (const [n, v] of [[1, 4], [2, 5], [3, 2]]) assert.equal((await answer(env, 's1', v, n)).status, 200);
	assert.equal((await answer(env, 's1', 6, 4)).status, 400);
	const r = await results(env, 's1');
	assert.deepEqual([r.data.type, r.data.values, r.data.median], ['number', [2, 4, 5], 4]);
});

test('re-ask: copies the original, must match its type, and compares per phone and per team', async () => {
	const CH = { type: 'choice', prompt: 'Would you eat it?', options: ['Yes', 'No', "Don't know"] };
	const env = await setup({ c1: CH, team: { type: 'choice', prompt: 'Team?', options: ['Red', 'Blue'] } });
	assert.equal((await put(env, 'c2', { reaskOf: 'nope' })).status, 404);
	assert.equal((await put(env, 'c2', { reaskOf: 'c1', type: 'text', prompt: 'x' })).status, 400, 'a different type');
	assert.equal((await put(env, 'c1', { reaskOf: 'c1' })).status, 400, 'not itself');
	const r = await put(env, 'c2', { reaskOf: 'c1' });
	assert.equal(r.status, 200);
	assert.deepEqual([r.data.question.prompt, r.data.question.options, r.data.question.reaskOf], [CH.prompt, CH.options, 'c1']);
	assert.equal((await put(env, 'c3', { reaskOf: 'c1', prompt: 'And now?' })).data.question.prompt, 'And now?');
	assert.equal((await results(env, 'c1', { compare: true })).status, 400, 'the original is not a re-ask');
	await open(env, 'c1');
	await answer(env, 'c1', 0, 1, 'Red'); await answer(env, 'c1', 1, 2, 'Red'); await answer(env, 'c1', 1, 3, 'Blue'); await answer(env, 'c1', 2, 4);
	await open(env, 'c2');
	await answer(env, 'c2', 0, 1, 'Red'); await tick(); await answer(env, 'c2', 0, 2, 'Red'); await tick(); await answer(env, 'c2', 0, 3, 'Blue'); await tick(); await answer(env, 'c2', 1, 5);
	const c = await results(env, 'c2', { compare: true });
	assert.equal(c.status, 200);
	assert.deepEqual([c.data.compare, c.data.reaskOf, c.data.type, c.data.beforeRestored], [true, 'c1', 'choice', false]);
	assert.deepEqual([c.data.before.counts, c.data.after.counts, c.data.after.reaskOf], [[1, 2, 1], [3, 1, 0], 'c1']);
	const pp = c.data.perPhone;
	assert.deepEqual([pp.both, pp.changed, pp.same, pp.onlyBefore, pp.onlyAfter], [3, 2, 1, 1, 1]);
	assert.deepEqual(pp.changes.map((x) => [x.from.option, x.to.option, x.changed, x.team ?? null]), [[0, 0, false, 'Red'], [1, 0, true, 'Red'], [1, 0, true, 'Blue']]);
	assert.deepEqual(pp.changes[1].from, { option: 1, text: 'No' });
	assert.deepEqual(pp.moves, [[1, 0, 0], [2, 0, 0], [0, 0, 0]]);
	assert.deepEqual(c.data.teams, [{ team: 'Blue', before: { count: 1, counts: [0, 1, 0] }, after: { count: 1, counts: [1, 0, 0] } }, { team: 'Red', before: { count: 2, counts: [1, 1, 0] }, after: { count: 2, counts: [2, 0, 0] } }]);
	assert.ok(!JSON.stringify(c.data).includes('device-'), 'never which phone');
});

test('re-ask of numbers and orders: from/to values and team aggregates', async () => {
	const env = await setup({ n1: SCALE, o1: ORDER });
	await put(env, 'n2', { reaskOf: 'n1' });
	await put(env, 'o2', { reaskOf: 'o1' });
	await open(env, 'n1'); await answer(env, 'n1', 2, 1, 'Red'); await answer(env, 'n1', 3, 2, 'Red');
	await open(env, 'n2'); await answer(env, 'n2', 4, 1, 'Red'); await answer(env, 'n2', 3, 2, 'Red');
	const n = (await results(env, 'n2', { compare: true })).data;
	assert.equal((await state(env)).data.questions.find((q) => q.id === 'n2').display, 'scale', 'the scale is copied too');
	assert.deepEqual(n.perPhone.changes.map((x) => [x.from, x.to, x.changed]), [[2, 4, true], [3, 3, false]]);
	assert.deepEqual(n.teams, [{ team: 'Red', before: { count: 2, mean: 2.5, median: 2.5 }, after: { count: 2, mean: 3.5, median: 3.5 } }]);
	await open(env, 'o1'); await answer(env, 'o1', [0, 1, 2, 3], 1);
	await open(env, 'o2'); await answer(env, 'o2', [3, 2, 1, 0], 1);
	const o = (await results(env, 'o2', { compare: true, token: TOKEN })).data;
	assert.deepEqual([o.perPhone.changes[0].from, o.perPhone.changes[0].to], [[0, 1, 2, 3], [3, 2, 1, 0]]);
	assert.deepEqual([o.before.scores[0].distance, o.after.scores[0].distance], [6, 0], 'scores both rounds for the presenter');
	assert.equal(o.perPhone.moves, undefined);
	assert.deepEqual(o.teams, []);
});

test('re-ask of a frozen poll with restored totals (Wednesday\'s p101-2): totals only, perPhone null, flagged', async () => {
	const P101 = { type: 'choice', prompt: 'Which altProtein would you most want to work on', options: ['Cultivated Meat', 'Plant Based', 'Biomass Ferm.', 'Precision Ferm.', 'Insects', 'Other'] };
	const env = await setup({ 'p101-2': P101 });
	env.DB.raw.exec(readFileSync(new URL('../eventsandeye/migrations/0013_glasgow_frozen_polls.sql', import.meta.url), 'utf8'));
	const r = await put(env, 'p101-r', { reaskOf: 'p101-2', prompt: 'Which altProtein would you most want to work on, now?' });
	assert.equal(r.status, 200, 'a frozen poll can be re-asked (its own definition is untouched)');
	await open(env, 'p101-r');
	await answer(env, 'p101-r', 2, 1, 'Red'); await answer(env, 'p101-r', 0, 2);
	const c = (await results(env, 'p101-r', { compare: true })).data;
	assert.equal(c.beforeRestored, true);
	assert.equal(c.perPhone, null);
	assert.match(c.perPhoneNote, /restored totals/);
	assert.deepEqual([c.before.counts, c.before.frozen, c.before.restored], [[3, 3, 4, 1, 1, 0], true, true]);
	assert.deepEqual(c.after.counts, [1, 0, 1, 0, 0, 0]);
	assert.deepEqual(c.teams, [{ team: 'Red', before: null, after: { count: 1, counts: [0, 0, 1, 0, 0, 0] } }]);
	// A frozen poll with real answers kept still matches phones.
	await put(env, 'live', { type: 'choice', prompt: 'x', options: ['A', 'B'] });
	await open(env, 'live'); await answer(env, 'live', 0, 1);
	await call(env, db.postFreeze, 'POST', '/freeze', { set: SET, q: 'live' });
	await put(env, 'live-r', { reaskOf: 'live' });
	await open(env, 'live-r'); await answer(env, 'live-r', 1, 1);
	const l = (await results(env, 'live-r', { compare: true })).data;
	assert.deepEqual([l.beforeRestored, l.perPhone.changed, l.before.frozen], [false, 1, true]);
});

test('re-ask of a word cloud: rounds side by side, no per-phone matching', async () => {
	const env = await setup({ w1: { type: 'text', prompt: 'One word?', maxLength: 40, multiple: true } });
	await put(env, 'w2', { reaskOf: 'w1' });
	const c = (await results(env, 'w2', { compare: true })).data;
	assert.equal(c.perPhone, null);
	assert.match(c.perPhoneNote, /word cloud/);
	assert.equal(c.before.type, 'text');
});

test('new answers follow the same retention: cleared by clear all, deleted with their team at delete_after', async () => {
	const env = await setup({ o1: ORDER, t1: TAP });
	await open(env, 'o1'); await answer(env, 'o1', [0, 1, 2, 3], 1, 'Red');
	await open(env, 't1'); await answer(env, 't1', 'A', 1, 'Red');
	const cl = await call(env, aud.postClear, 'POST', '/clear', { set: SET, all: true });
	assert.equal(cl.data.answers, 2);
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM glasgow_answer_teams').get().n, 0);
	await open(env, 'o1'); await answer(env, 'o1', [0, 1, 2, 3], 2, 'Blue');
	const row = env.DB.raw.prepare("SELECT delete_after FROM glasgow_answers WHERE q = 'o1'").get();
	assert.equal(row.delete_after, '2026-12-25T00:00:00Z', 'the set\'s delete date');
	env.DB.raw.exec("UPDATE glasgow_answers SET delete_after = '2000-01-01T00:00:00Z'; UPDATE glasgow_answer_teams SET delete_after = '2000-01-01T00:00:00Z'");
	await db.purge(env);
	assert.equal((await results(env, 'o1')).data.count, 0);
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM glasgow_answer_teams').get().n, 0);
});

test('pictures: presenter-only upload, checked type and size, served from amybo.org, deletable', async () => {
	const env = await setup();
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
	const send = (bytes, type, token = TOKEN) => db.postImage(env, new Request('https://amybo.org/api/glasgow/image', { method: 'POST', headers: { 'content-type': type, ...(token ? { 'x-presenter-token': token } : {}) }, body: bytes }));
	assert.equal((await send(png, 'image/png', null)).status, 401);
	assert.equal((await send(png, 'image/png', 'nope')).status, 401);
	assert.equal((await send(png, 'image/svg+xml')).status, 415, 'no SVG (scripts)');
	assert.equal((await send(png, 'image/jpeg')).status, 415, 'the bytes must match the type');
	assert.equal((await send(new Uint8Array(db.IMAGE_LIMIT + 1).fill(0x89), 'image/png')).status, 413);
	const up = await send(png, 'image/png');
	const body = await up.json();
	assert.equal(up.status, 200);
	assert.match(body.url, /^\/api\/glasgow\/image\/[A-Za-z0-9_-]{20}\.png$/);
	assert.equal(checkImage(body.url), body.url, 'usable as a tap question\'s image');
	const got = await db.getImage(env, body.name);
	assert.equal(got.status, 200);
	assert.equal(got.headers.get('content-type'), 'image/png');
	assert.match(got.headers.get('cache-control'), /immutable/);
	assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
	assert.deepEqual(new Uint8Array(await got.arrayBuffer()), png);
	assert.equal((await db.getImage(env, '../etc/passwd')).status, 404);
	const del = (token) => db.deleteImage(env, new Request('https://amybo.org/api/glasgow/image/' + body.name, { method: 'DELETE', headers: token ? { 'x-presenter-token': token } : {} }), body.name);
	assert.equal((await del(null)).status, 401);
	assert.equal((await del(TOKEN)).status, 200);
	assert.equal((await db.getImage(env, body.name)).status, 404);
	assert.equal((await del(TOKEN)).status, 404);
});

test('the lecture the header names: presenter-only, tidied, in /state, cleared with null', async () => {
	const env = await setup();
	const post = (body, token) => call(env, db.postLecture, 'POST', '/lecture', { set: SET, ...body }, { token });
	assert.equal((await state(env)).data.lecture, null, 'none until the deck says');
	assert.equal((await post({ lecture: 'Ethics' }, null)).status, 401);
	assert.equal((await post({ lecture: 'x'.repeat(41) }, TOKEN)).status, 400);
	assert.equal((await post({ lecture: 42 }, TOKEN)).status, 400);
	const r = await post({ lecture: '  Ethics \n' }, TOKEN);
	assert.deepEqual([r.status, r.data.lecture], [200, 'Ethics']);
	assert.equal((await state(env)).data.lecture, 'Ethics');
	await post({ lecture: 'Culture' }, TOKEN);
	assert.equal((await state(env)).data.lecture, 'Culture', 'the latest wins');
	assert.equal((await post({ lecture: null }, TOKEN)).data.lecture, null);
	assert.equal((await state(env)).data.lecture, null);
});
