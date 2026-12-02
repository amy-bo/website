// Live lecture polling: "Other" on a choice question. A student types an option; it is added for everyone to vote on.
// Against the real src/glasgow/ code on an in-memory SQLite stand-in for D1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { d1 } from './helpers/d1.mjs';

register('./helpers/ts-resolve.mjs', import.meta.url);
const db = await import('../src/glasgow/db.ts');
const aud = await import('../src/glasgow/audience.ts');
const { checkQuestion } = await import('../src/glasgow/questions.ts');
const { tidyOption, decideOther, effectiveChoice, OTHER_CAP } = await import('../src/glasgow/core.ts');

const TOKEN = 'unit-presenter';
const SET = 'why-2026';
const dev = (n) => `device-${String(n).padStart(12, '0')}`;
const PROTEIN = { type: 'choice', prompt: 'Which protein would you try?', options: ['Beef', 'Spirulina'], other: true };

async function setup(defs = {}) {
	const DB = d1();
	const env = { DB, GLASGOW_PRESENTER_TOKEN: TOKEN, TOKEN_SECRET: 'unit' };
	await db.ensureSchema(DB);
	for (const [id, def] of Object.entries(defs)) assert.equal((await put(env, id, def)).status, 200, id);
	return env;
}
async function call(env, fn, method, path, body, { token = TOKEN, extra = [], ip = '192.0.2.9' } = {}) {
	const headers = { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(token ? { 'x-presenter-token': token } : {}) };
	const req = new Request('https://amybo.org/api/glasgow' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	const res = await fn(env, req, ...extra);
	return { status: res.status, data: await res.json() };
}
const put = (env, id, def) => call(env, db.putQuestion, 'PUT', `/questions/${id}`, { set: SET, ...def }, { extra: [id] });
const open = (env, q) => call(env, db.postCurrent, 'POST', '/current', { set: SET, q });
const answer = (env, q, value, n) => call(env, db.postAnswer, 'POST', '/answer', { set: SET, q, value, device: dev(n) }, { token: null, ip: `192.0.2.${n % 250}` });
const results = (env, q, compare = false) => call(env, (e, r) => db.getResults(e, SET, q, r), 'GET', `/results?q=${q}${compare ? '&compare=1' : ''}`, undefined, { token: null });
const state = async (env, id) => (await call(env, (e) => db.getState(e, SET), 'GET', '/state')).data.questions.find((x) => x.id === id);
const hide = (env, q, option, hidden = true) => call(env, db.postHide, 'POST', '/hide', { set: SET, q, option, hidden });

test('tidy, compare and cap: the pure rules', () => {
	assert.equal(tidyOption('  Insects\n\t and  worms '), 'Insects and worms');
	assert.equal(tidyOption('a\u0000b'), 'a b');
	for (const bad of ['', '   ', 'x'.repeat(41), 5, null, undefined]) assert.equal(tidyOption(bad), null, JSON.stringify(bad));
	assert.equal(tidyOption('é'.repeat(40)), 'é'.repeat(40));
	const opts = ['Beef', 'Spirulina', 'Insects'];
	assert.deepEqual(decideOther(opts, 1, '  beef '), { ok: true, vote: 0, text: 'Beef' });
	assert.deepEqual(decideOther(opts, 1, 'INSECTS'), { ok: true, vote: 2, text: 'Insects' });
	assert.deepEqual(decideOther(opts, 1, 'Mycoprotein'), { ok: true, add: 'Mycoprotein' });
	assert.equal(decideOther(opts, OTHER_CAP, 'Mycoprotein').ok, false);
	assert.deepEqual(decideOther(opts, OTHER_CAP, 'insects'), { ok: true, vote: 2, text: 'Insects' }, 'a match is still a vote at the cap');
	assert.equal(decideOther(opts, 0, '').ok, false);
	const q = { id: 'p', type: 'choice', prompt: 'P', options: ['A', 'B'], colors: ['#111111', null], other: true };
	assert.deepEqual(effectiveChoice(q, [{ text: 'C', hidden: 0 }, { text: 'D', hidden: 1 }]),
		{ ...q, options: ['A', 'B', 'C', 'D'], colors: ['#111111', null, null, null], base: 2, hidden: [3] });
	const plain = { id: 'p', type: 'choice', prompt: 'P', options: ['A', 'B'] };
	assert.equal(effectiveChoice(plain, [{ text: 'C', hidden: 0 }]), plain);
});

test('"other" is kept in the definition, checked, and fine on a re-ask', async () => {
	assert.equal(checkQuestion('p1', PROTEIN).question.other, true);
	assert.ok(!('other' in checkQuestion('p1', { ...PROTEIN, other: false }).question));
	assert.equal(checkQuestion('p1', { ...PROTEIN, other: 'yes' }).ok, false);
	const env = await setup({ p1: PROTEIN });
	const r = await put(env, 'p2', { reaskOf: 'p1' });
	assert.equal(r.status, 200);
	assert.equal(r.data.question.other, true);
	assert.equal((await put(env, 'p3', { reaskOf: 'p1', type: 'choice', prompt: 'Again?', options: ['Beef', 'Spirulina'], other: true })).data.question.other, true);
});

test('adding, voting by text, dedupe, indices, state and results', async () => {
	const env = await setup({ p1: PROTEIN });
	assert.equal((await answer(env, 'p1', { other: 'Insects' }, 1)).status, 409, 'not open yet');
	await open(env, 'p1');
	let a = await answer(env, 'p1', { other: '  Insects ' }, 1);
	assert.deepEqual([a.status, a.data.value, a.data.option, a.data.added], [200, 2, 'Insects', true]);
	a = await answer(env, 'p1', { other: 'insects' }, 2);
	assert.deepEqual([a.data.value, a.data.option, a.data.added], [2, 'Insects', false], 'same words, any case: a vote, not a second option');
	a = await answer(env, 'p1', { other: 'SPIRULINA' }, 3);
	assert.deepEqual([a.data.value, a.data.option, a.data.added], [1, 'Spirulina', false], 'a base option too');
	a = await answer(env, 'p1', { other: 'Mycoprotein' }, 4);
	assert.equal(a.data.value, 3);
	assert.equal((await answer(env, 'p1', 3, 5)).status, 200, 'a plain index may be an added option');
	assert.equal((await answer(env, 'p1', 4, 6)).status, 400, 'but not past the end');
	for (const bad of ['', '   ', 'x'.repeat(41)]) {
		const r = await answer(env, 'p1', { other: bad }, 7);
		assert.equal(r.status, 400); assert.match(r.data.error, /1 to 40 characters/);
	}
	// One vote per phone, replaceable: phone 1 moves from Insects to Beef.
	await answer(env, 'p1', 0, 1);
	const s = await state(env, 'p1');
	assert.deepEqual([s.options, s.other, s.base, s.hidden], [['Beef', 'Spirulina', 'Insects', 'Mycoprotein'], true, 2, []]);
	const r = await results(env, 'p1');
	assert.deepEqual([r.data.options, r.data.counts, r.data.other, r.data.base, r.data.hidden], [['Beef', 'Spirulina', 'Insects', 'Mycoprotein'], [1, 1, 1, 2], true, 2, []]);
	assert.deepEqual(r.data.picks.map((p) => p.text).sort(), ['Beef', 'Insects', 'Mycoprotein', 'Mycoprotein', 'Spirulina']);
	// A question without "other" ignores {other} and keeps its own options.
	await put(env, 'plain', { type: 'choice', prompt: 'Plain', options: ['A', 'B'] });
	await open(env, 'plain');
	assert.equal((await answer(env, 'plain', { other: 'C' }, 1)).status, 400);
	assert.ok(!('other' in (await state(env, 'plain'))));
});

test('blocked words are added hidden; the presenter hides and shows added options only', async () => {
	const env = await setup({ p1: PROTEIN });
	await open(env, 'p1');
	const a = await answer(env, 'p1', { other: 'sh1t' }, 1);
	assert.deepEqual([a.status, a.data.value, a.data.added], [200, 2, true]);
	await answer(env, 'p1', { other: 'Insects' }, 2);
	assert.deepEqual((await state(env, 'p1')).hidden, [2]);
	assert.equal((await hide(env, 'p1', 3)).status, 200);
	assert.deepEqual((await results(env, 'p1')).data.hidden, [2, 3]);
	assert.equal((await hide(env, 'p1', 2, false)).status, 200);
	assert.deepEqual((await state(env, 'p1')).hidden, [3]);
	const base = await hide(env, 'p1', 1);
	assert.equal(base.status, 400); assert.equal(base.data.error, 'Only options the audience added can be hidden.');
	assert.equal((await hide(env, 'p1', 9)).status, 404);
	assert.equal((await call(env, db.postHide, 'POST', '/hide', { set: SET, q: 'p1', option: 2 }, { token: 'wrong' })).status, 401);
	// A hidden option still matches: typing it again is a vote for it, not a new option.
	const again = await answer(env, 'p1', { other: 'INSECTS' }, 3);
	assert.deepEqual([again.data.value, again.data.added], [3, false]);
});

test('at most 20 added options; then only votes', async () => {
	const env = await setup({ p1: PROTEIN });
	await open(env, 'p1');
	for (let i = 0; i < OTHER_CAP; i++) assert.equal((await answer(env, 'p1', { other: `Option ${i}` }, i + 1)).data.added, true);
	const r = await answer(env, 'p1', { other: 'One more' }, 99);
	assert.equal(r.status, 400); assert.equal(r.data.error, 'There are enough options now: please vote for one of them.');
	assert.equal((await answer(env, 'p1', { other: 'option 5' }, 99)).data.value, 7);
	assert.equal((await state(env, 'p1')).options.length, 2 + OTHER_CAP);
});

test('clear, frozen polls, delete and expiry remove added options', async () => {
	const env = await setup({ p1: PROTEIN, p9: { ...PROTEIN, prompt: 'Frozen one' } });
	await open(env, 'p9'); await answer(env, 'p9', { other: 'Kept' }, 1);
	await call(env, db.postFreeze, 'POST', '/freeze', { set: SET, q: 'p9' });
	await open(env, 'p1'); await answer(env, 'p1', { other: 'Insects' }, 1);
	await call(env, aud.postClear, 'POST', '/clear', { set: SET, q: 'p1' });
	assert.deepEqual((await state(env, 'p1')).options, ['Beef', 'Spirulina']);
	assert.equal((await answer(env, 'p9', { other: 'Nope' }, 2)).status, 409, 'frozen: no answers');
	await answer(env, 'p1', { other: 'Again' }, 1);
	await call(env, aud.postClear, 'POST', '/clear', { set: SET, all: true });
	assert.deepEqual((await state(env, 'p1')).options, ['Beef', 'Spirulina']);
	assert.deepEqual((await state(env, 'p9')).options, ['Beef', 'Spirulina', 'Kept'], 'a frozen poll keeps its added options');
	await answer(env, 'p1', { other: 'Expiring' }, 1);
	await env.DB.prepare("UPDATE glasgow_options SET delete_after = '2000-01-01T00:00:00Z' WHERE text = 'Expiring'").run();
	await db.purge(env);
	assert.deepEqual((await state(env, 'p1')).options, ['Beef', 'Spirulina']);
});

test('re-ask compare covers added options in values and the moves matrix', async () => {
	const env = await setup({ p1: PROTEIN });
	await open(env, 'p1');
	await answer(env, 'p1', { other: 'Insects' }, 1);
	await answer(env, 'p1', 0, 2);
	await put(env, 'p2', { reaskOf: 'p1' });
	await open(env, 'p2');
	await answer(env, 'p2', 1, 1);
	await answer(env, 'p2', { other: 'Mycoprotein' }, 2);
	const c = await results(env, 'p2', true);
	assert.equal(c.status, 200);
	assert.deepEqual(c.data.before.options, ['Beef', 'Spirulina', 'Insects']);
	assert.deepEqual(c.data.after.options, ['Beef', 'Spirulina', 'Mycoprotein']);
	assert.deepEqual(c.data.perPhone.changes.map((x) => [x.from.text, x.to.text]).sort(), [['Beef', 'Mycoprotein'], ['Insects', 'Spirulina']]);
	assert.equal(c.data.perPhone.moves[2][1], 1);
	assert.equal(c.data.perPhone.moves[0][2], 1);
});
