// Zotero sync by push (src/zotero/stream.ts, the ZoteroStream Durable Object's logic) against a stand-in for
// wss://stream.zotero.org that behaves as the real one did on 9 Dec 2026: "connected" first, subscriptionsCreated for a
// good key, and the whole connection closed with 4403 for a key it does not accept. The syncs it triggers are the real
// src/zotero/sync.ts against the in-memory Zotero of tests/zotero.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { d1 } from './helpers/d1.mjs';
import { FakeZotero, Library } from './helpers/zotero-fake.mjs';

register('./helpers/ts-resolve.mjs', import.meta.url);
const core = await import('../src/zotero/core.ts');
const { runZoteroSync, takeLock, dropLock } = await import('../src/zotero/sync.ts');
const S = await import('../src/zotero/stream.ts');

const FX = JSON.parse(readFileSync(new URL('./fixtures/zotero/libraries.json', import.meta.url), 'utf8'));
const MIGRATIONS = new URL('../eventsandeye/migrations/', import.meta.url);
const U = FX.userId, G = FX.groupId, CK = FX.collection.key;
const USER_KEY = 'Ruser0readonly0key000001', OTHER_KEY = 'Rother0readonly0key00002', GROUP_KEY = 'Ggroup0write0key00000001';
const SECRET = ['unit', 'test', 'only'].join('-').repeat(4);
const READ_ONLY = { user: { library: true, notes: true, files: false, write: false } };
const OTHER = 424242;

/** The stand-in stream server. */
class FakeSocket {
	constructor(server) {
		this.server = server;
		this.sent = [];
		this.l = { message: [], close: [], error: [] };
		this.closedBy = null;
	}
	addEventListener(t, f) { this.l[t].push(f); }
	send(d) {
		if (this.closedBy) throw new Error('socket closed');
		const m = JSON.parse(d);
		this.sent.push(m);
		queueMicrotask(() => this.server.handle(this, m));
	}
	close(code, reason) { this.closedBy = { by: 'us', code, reason }; }
	emit(obj) { if (!this.closedBy) for (const f of this.l.message) f({ data: JSON.stringify(obj) }); }
	serverClose(code, reason = '') { this.closedBy = { by: 'zotero', code, reason }; for (const f of this.l.close) f({ code, reason }); }
}
class FakeStream {
	constructor() { this.sockets = []; this.valid = new Set([USER_KEY, OTHER_KEY]); this.silent = null; this.connects = 0; this.down = false; }
	connect = async () => {
		this.connects++;
		if (this.down) throw new Error('connect ECONNREFUSED');
		const ws = new FakeSocket(this);
		this.sockets.push(ws);
		setTimeout(() => ws.emit({ event: 'connected', retry: 10000 }), 0);
		return ws;
	};
	get ws() { return this.sockets.at(-1); }
	handle(ws, m) {
		if (this.silent === ws) return; // a dead line: nothing comes back on it
		if (m.action === 'createSubscriptions') {
			const s = m.subscriptions[0];
			if (!this.valid.has(s.apiKey)) return ws.serverClose(4403, 'Invalid API key');
			ws.emit({ event: 'subscriptionsCreated', subscriptions: [{ apiKey: s.apiKey, topics: s.topics }], errors: [] });
		}
		if (m.action === 'deleteSubscriptions') ws.emit({ event: 'subscriptionsDeleted' });
	}
	/** Keys sent in subscriptions on a socket, in order. */
	subscribed(ws = this.ws) { return ws.sent.filter((m) => m.action === 'createSubscriptions').map((m) => m.subscriptions[0]); }
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function world({ configured = true, sync } = {}) {
	const z = new FakeZotero({
		keys: {
			[USER_KEY]: { userID: U, username: 'example', displayName: 'Example Member', access: READ_ONLY },
			[OTHER_KEY]: { userID: OTHER, username: 'other', displayName: 'Another Member', access: READ_ONLY },
			[GROUP_KEY]: { userID: 2, username: 'martin', access: { user: { library: true }, groups: { [G]: { library: true, write: true } } } },
		},
		user: new Library('user', U, FX.user, FX.userVersion),
		group: new Library('group', G, FX.group, FX.groupVersion),
		collections: [FX.collection],
	});
	const DB = d1();
	for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) DB.raw.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
	const env = { DB, DEV_MODE: 'true', TOKEN_SECRET: 'unit-'.repeat(8), NOTIFY_EMAIL: 'hello@amybo.org', SITE_URL: 'https://amybo.org', ZOTERO_GROUP_ID: String(G), ZOTERO_PUSH: 'true', ...(configured ? { ZOTERO_GROUP_KEY: GROUP_KEY, ZOTERO_KEY_SECRET: SECRET } : {}) };
	const clock = { t: Date.parse('2026-12-09T20:00:00Z') };
	const kv = new Map();
	const store = { alarm: null, get: async (k) => structuredClone(kv.get(k)), put: async (k, v) => void kv.set(k, structuredClone(v)), setAlarm: async (t) => void (store.alarm = t) };
	const stream = new FakeStream();
	const lines = [];
	const syncs = [];
	const realSync = (ids) => runZoteroSync(env, { fetch: z.fetch, userIds: ids });
	const s = new S.StreamCore({ env, store, connect: stream.connect, now: () => clock.t, say: (l) => lines.push(l), sync: async (ids) => { syncs.push(ids); return (sync ?? realSync)(ids); } });
	return { z, DB, env, clock, store, stream, s, lines, syncs };
}
async function signUp(w, { userId = U, key = USER_KEY, status = 'active' } = {}) {
	const now = new Date().toISOString();
	w.DB.raw.prepare("INSERT INTO zotero_people (user_id, username, display_name, key_enc, key_hash, status, next_due, created_at, updated_at) VALUES (?, 'example', 'Example Member', ?, ?, ?, 0, ?, ?)")
		.run(userId, await core.encryptKey(SECRET, key), await core.keyHash(key), status, now, now);
}
/** Move the clock on and run the alarm if it is due, as the runtime would. */
async function advance(w, ms) {
	w.clock.t += ms;
	if (w.store.alarm != null && w.store.alarm <= w.clock.t) await w.s.alarm();
	await tick();
}
const groupTops = (w) => [...w.z.group.objects.values()].filter((o) => !o.data.parentItem);
function addPaper(w, key = 'PUSHPAP1') {
	w.z.user.put(key, { itemType: 'journalArticle', title: 'A paper added while the stream listens', creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Example' }], DOI: '10.9999/push.2026.001', date: '2026', tags: [], collections: [CK], relations: {} });
	return w.z.user.version;
}
const subscribedTopics = (w) => w.stream.subscribed().map((x) => x.topics);

// ---------- connecting ----------

test('without the group key or the secret, push does nothing: no connection, no alarm', async () => {
	const w = world({ configured: false });
	await signUp(w);
	await w.s.ensure();
	assert.equal(w.stream.connects, 0);
	assert.equal(w.store.alarm, null);
	const off = world();
	off.env.ZOTERO_PUSH = 'false';
	await off.s.ensure();
	assert.equal(off.stream.connects, 0, 'ZOTERO_PUSH = "false" switches it off');
	const unset = world();
	delete unset.env.ZOTERO_PUSH;
	await unset.s.ensure();
	assert.equal(unset.stream.connects, 0, 'push is off unless ZOTERO_PUSH = "true"');
});

test('connects, subscribes each person to their own library only, one key at a time, and syncs them once to catch up', async () => {
	const w = world({ sync: async (ids) => ({ ran: true, requests: 2, people: ids.map((id) => ({ userId: id, status: 'active', created: [], updated: [], unchanged: [], skipped: [], removed: [], notesCreated: 0, notesUpdated: 0, highlightNotes: 0, left: 0, errors: [] })) }) });
	await signUp(w);
	await signUp(w, { userId: OTHER, key: OTHER_KEY });
	await signUp(w, { userId: 777, key: 'Rstopped0key000000000003', status: 'stopped' });
	await w.s.ensure();
	const st = await w.s.status();
	assert.equal(st.connected, true);
	assert.deepEqual(st.subscribed.sort(), [U, OTHER].sort());
	assert.deepEqual(subscribedTopics(w).sort(), [[`/users/${OTHER}`], [`/users/${U}`]].sort(), 'never a group, never an empty topic list');
	assert.equal(w.stream.ws.sent.length, 2, 'two messages: one key each, the stopped person\'s never');
	assert.ok(w.store.alarm <= w.clock.t + S.WATCHDOG_MS, 'the watchdog alarm is set');
	await advance(w, 2500);
	assert.deepEqual(w.syncs.flat().sort(), [U, OTHER].sort(), 'a catch-up sync after subscribing, as Zotero advises');
	assert.ok(!w.lines.join('\n').includes(USER_KEY) && !JSON.stringify(st).includes(USER_KEY), 'a key is never logged or reported');
	assert.ok(![...JSON.stringify(await w.store.get('due')) + JSON.stringify(await w.store.get('bad'))].join('').includes('Ruser0'), 'nor stored');
});

// ---------- the push ----------

test('a change pushes a sync ~30 s after the last update of a burst: the new paper reaches the group, once', async () => {
	const w = world();
	await signUp(w);
	await w.s.ensure();
	await advance(w, 2500); // the catch-up sync
	assert.equal(w.syncs.length, 1);
	const before = groupTops(w).length;

	const v = addPaper(w);
	w.stream.ws.emit({ event: 'topicUpdated', topic: `/users/${U}`, version: v });
	await tick();
	await advance(w, 20_000);
	w.stream.ws.emit({ event: 'topicUpdated', topic: `/users/${U}`, version: v + 1 }); // a second edit in the burst
	await tick();
	await advance(w, 20_000);
	assert.equal(w.syncs.length, 1, 'not yet: 30 s after the last update');
	await advance(w, 10_000);
	assert.equal(w.syncs.length, 2, 'synced 30 s after the last update');
	assert.deepEqual(w.syncs[1], [U]);
	assert.equal(groupTops(w).length, before + 1, 'the paper is in the group');
	const copy = groupTops(w).find((o) => o.data.title === 'A paper added while the stream listens');
	assert.ok(copy.data.tags.some((t) => t.tag === 'Closed Access'));
	assert.match(w.lines.join('\n'), /synced user \d+ .*created 1/);
	assert.deepEqual((await w.s.status()).due, {}, 'nothing left due');
	await advance(w, 60_000);
	assert.equal(groupTops(w).length, before + 1, 'never twice');
});

test('a long burst still syncs within 3 minutes of its first change', async () => {
	const w = world({ sync: async () => ({ ran: true, requests: 1, people: [] }) });
	await signUp(w);
	await w.s.ensure();
	await advance(w, 2500);
	const n = w.syncs.length;
	for (let i = 0; i < 12; i++) {
		w.stream.ws.emit({ event: 'topicUpdated', topic: `/users/${U}`, version: 100 + i });
		await tick();
		await advance(w, 20_000);
	}
	assert.ok(w.syncs.length > n, 'synced during the burst, by MAX_WAIT_MS');
});

test('changes to topics nobody here subscribed (a group, another user) are ignored', async () => {
	const w = world();
	await signUp(w);
	await w.s.ensure();
	await advance(w, 2500);
	w.stream.ws.emit({ event: 'topicUpdated', topic: `/groups/${G}`, version: 9 });
	w.stream.ws.emit({ event: 'topicUpdated', topic: '/users/1', version: 9 });
	w.stream.ws.emit({ event: 'something new', topic: `/users/${U}` });
	await tick();
	await advance(w, 60_000);
	assert.equal(w.syncs.length, 1, 'only the catch-up sync');
});

test('a sync that runs out of its request budget carries on 10 s later until done', async () => {
	let left = 2;
	const w = world({ sync: async (ids) => ({ ran: true, requests: 35, people: [{ userId: ids[0], status: 'active', created: [], updated: [], unchanged: [], skipped: [], removed: [], notesCreated: 0, notesUpdated: 0, highlightNotes: 0, left: left--, errors: [] }] }) });
	await signUp(w);
	await w.s.ensure();
	await advance(w, 2500);
	await advance(w, 10_000);
	await advance(w, 10_000);
	assert.equal(w.syncs.length, 3);
	assert.deepEqual((await w.s.status()).due, {});
});

test('one run at a time: while the cron holds the run lock, a push waits and then runs', async () => {
	const w = world();
	await signUp(w);
	const lock = await takeLock(w.DB, Date.now());
	assert.ok(lock);
	assert.equal(await takeLock(w.DB, Date.now()), null, 'a second taker is refused');
	await w.s.ensure();
	await advance(w, 2500);
	assert.match((await w.s.status()).due[U]?.why ?? '', /subscribed/, 'still due: it was locked out');
	assert.match((await runZoteroSync(w.env, { fetch: w.z.fetch, userIds: [U] })).why, /locked/);
	await dropLock(w.DB, lock);
	await advance(w, 30_000);
	assert.deepEqual((await w.s.status()).due, {}, 'ran once the lock was free');
	assert.equal(await takeLock(w.DB, Date.now() + 11 * 60_000) != null, true, 'and an abandoned lock expires');
});

// ---------- keys going away ----------

test('a key Zotero refuses (4403 closes the connection): that person is synced at once and marked revoked; the others carry on', async () => {
	const w = world();
	await signUp(w, { userId: OTHER, key: OTHER_KEY });
	await signUp(w);
	w.stream.valid.delete(USER_KEY);
	w.z.revoked.add(USER_KEY);
	await w.s.ensure();
	// Whichever order: the refused key is blamed, and the next connection leaves it out.
	for (let i = 0; i < 5 && w.syncs.length === 0; i++) await advance(w, 1500);
	assert.ok(w.syncs.some((ids) => ids.includes(U)), 'synced at once');
	const row = w.DB.raw.prepare('SELECT status, key_enc FROM zotero_people WHERE user_id = ?').get(U);
	assert.equal(row.status, 'revoked');
	assert.equal(row.key_enc, null, 'key dropped');
	assert.equal(w.DB.raw.prepare('SELECT COUNT(*) AS n FROM dev_outbox').get().n, 1, 'the admin is told, once');
	for (let i = 0; i < 4; i++) await advance(w, 5000);
	const st = await w.s.status();
	assert.equal(st.connected, true);
	assert.deepEqual(st.subscribed, [OTHER]);
	assert.ok(!w.stream.subscribed().some((x) => x.apiKey === USER_KEY), 'the refused key is not sent again');
});

test('topicRemoved for a person\'s library syncs them at once (a deleted key then shows as 403)', async () => {
	const w = world();
	await signUp(w);
	await w.s.ensure();
	await advance(w, 2500);
	w.z.revoked.add(USER_KEY);
	w.stream.ws.emit({ event: 'topicRemoved', apiKey: 'x', topic: `/users/${U}` });
	await tick();
	await advance(w, 1000);
	assert.equal(w.DB.raw.prepare('SELECT status FROM zotero_people WHERE user_id = ?').get(U).status, 'revoked');
	await advance(w, 60_000);
	assert.deepEqual((await w.s.status()).subscribed, [], 'and unsubscribed at the next check');
	assert.ok(w.stream.ws.sent.some((m) => m.action === 'deleteSubscriptions'));
});

test('sign-up and stop on the page reach the stream within a minute (the watchdog reads D1)', async () => {
	const w = world({ sync: async () => ({ ran: true, requests: 1, people: [] }) });
	await w.s.ensure();
	assert.equal(w.stream.connects, 1, 'connected even with nobody yet');
	await signUp(w);
	await advance(w, 60_000);
	assert.deepEqual((await w.s.status()).subscribed, [U]);
	w.DB.raw.prepare("UPDATE zotero_people SET status = 'stopped', key_enc = NULL, key_hash = NULL WHERE user_id = ?").run(U);
	await advance(w, 60_000);
	assert.deepEqual((await w.s.status()).subscribed, []);
	const del = w.stream.ws.sent.find((m) => m.action === 'deleteSubscriptions');
	assert.deepEqual(del.subscriptions, [{ apiKey: USER_KEY }], 'the subscription is taken off Zotero\'s side too');
});

// ---------- staying connected ----------

test('a dropped connection is made again after Zotero\'s retry, backing off, and everyone is subscribed again', async () => {
	const w = world({ sync: async () => ({ ran: true, requests: 1, people: [] }) });
	await signUp(w);
	await w.s.ensure();
	w.stream.ws.serverClose(1006, '');
	assert.equal((await w.s.status()).connected, false);
	w.stream.down = true;
	await advance(w, 10_000);
	assert.equal(w.stream.connects, 2, 'tried again after 10 s');
	await advance(w, 10_000);
	assert.equal(w.stream.connects, 2, 'then waits longer (20 s)');
	await advance(w, 10_000);
	assert.equal(w.stream.connects, 3);
	w.stream.down = false;
	for (let i = 0; i < 4; i++) await advance(w, 40_000);
	const st = await w.s.status();
	assert.equal(st.connected, true);
	assert.deepEqual(st.subscribed, [U]);
	assert.ok(w.store.alarm - w.clock.t <= S.WATCHDOG_MS);
});

test('a silent dead line is noticed by the 2-minute check and replaced', async () => {
	const w = world({ sync: async () => ({ ran: true, requests: 1, people: [] }) });
	await signUp(w);
	await w.s.ensure();
	const first = w.stream.ws;
	for (let i = 0; i < 9; i++) await advance(w, 60_000);
	assert.equal(w.stream.connects, 1, 'checks answered: the same connection');
	w.stream.silent = first;
	for (let i = 0; i < 3; i++) await advance(w, 60_000);
	assert.ok(w.stream.connects >= 2, 'reconnected');
	assert.equal(first.closedBy?.by, 'us');
	assert.equal((await w.s.status()).connected, true);
	const probe = first.sent.filter((m) => m.action === 'createSubscriptions');
	assert.ok(probe.length >= 2 && probe.every((m) => m.subscriptions[0].topics.length === 1), 'the check re-sends the same single topic');
});

test('the alarm is always re-armed within a minute while push is on, and a restart keeps what is due', async () => {
	const w = world({ sync: async () => { throw new Error('Zotero down'); } });
	await signUp(w);
	await w.s.ensure();
	await advance(w, 2500);
	assert.match(w.lines.join('\n'), /failed: Zotero down; trying again in 5 minutes/);
	const due = (await w.s.status()).due;
	assert.ok(due[U], 'kept for later');
	// A fresh object (eviction, deploy) on the same storage.
	const s2 = new S.StreamCore({ env: w.env, store: w.store, connect: w.stream.connect, now: () => w.clock.t, say: () => {}, sync: async () => ({ ran: true, requests: 1, people: [] }) });
	assert.deepEqual((await s2.status()).due, due);
	await s2.ensure();
	assert.ok(w.store.alarm - w.clock.t <= S.WATCHDOG_MS);
});

// ---------- the dry run, and the cron's daily backup ----------

test('ZOTERO_DRY_RUN: the sync reads but every write is refused before it leaves, and reported', async () => {
	const w = world();
	await signUp(w);
	addPaper(w);
	w.env.ZOTERO_DRY_RUN = 'true';
	const r = await runZoteroSync(w.env, { fetch: w.z.fetch, userIds: [U] });
	assert.equal(w.z.writes.length, 0);
	assert.ok(r.refused.length >= 1);
	assert.match(r.refused[0], /^dry run: POST \/groups\/\d+\/items not sent$/);
});

test('the cron\'s backup check with push on: ZOTERO_SYNC_MINUTES = 1440 makes a synced person next due a day later', async () => {
	const w = world();
	await signUp(w);
	w.env.ZOTERO_SYNC_MINUTES = '1440';
	await runZoteroSync(w.env, { fetch: w.z.fetch });
	const next = w.DB.raw.prepare('SELECT next_due FROM zotero_people WHERE user_id = ?').get(U).next_due;
	assert.ok(Math.abs(next - (Date.now() + 1440 * 60_000)) < 60_000);
	assert.equal((await runZoteroSync(w.env, { fetch: w.z.fetch })).why, 'nobody due');
	const toml = readFileSync(new URL('../workers/cron/wrangler.toml', import.meta.url), 'utf8');
	assert.match(toml, /new_sqlite_classes = \["ZoteroStream"\]/, 'SQLite-backed: the only kind on the Workers Free plan');
});

test('push is off by default: wrangler.toml says so, and the cron never addresses the Durable Object', async () => {
	const toml = readFileSync(new URL('../workers/cron/wrangler.toml', import.meta.url), 'utf8');
	assert.match(toml, /^ZOTERO_PUSH = "false"$/m);
	assert.doesNotMatch(toml, /^ZOTERO_SYNC_MINUTES/m, 'no fixed interval: the adaptive schedule');
	assert.match(toml, /class_name = "ZoteroStream"/, 'the class stays declared, so its migration stays valid');
	const { ensureStream } = await import('../workers/cron/ensure.ts');
	const touched = [];
	const ns = { idFromName: (n) => (touched.push(n), n), get: (id) => (touched.push(id), { fetch: async () => Response.json({ connected: true, subscribed: [] }) }) };
	const env = { ZOTERO_STREAM: ns, ZOTERO_GROUP_KEY: GROUP_KEY, ZOTERO_KEY_SECRET: SECRET };
	for (const push of [undefined, 'false', 'no', 'TRUE']) {
		await ensureStream({ ...env, ZOTERO_PUSH: push });
		assert.deepEqual(touched, [], `ZOTERO_PUSH = ${push}: not started`);
	}
	await ensureStream({ ...env, ZOTERO_PUSH: 'true' });
	assert.ok(touched.length > 0, 'started once push is on');
});
