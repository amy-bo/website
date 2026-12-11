// Zotero sync by push: the logic of the ZoteroStream Durable Object (workers/cron/stream.ts), kept here, free of the
// Workers runtime, so the tests can drive it with a stand-in WebSocket.
//
// Zotero's streaming API (https://www.zotero.org/support/dev/web_api/v3/streaming_api) tells a client the moment a
// library changes. One connection to wss://stream.zotero.org carries a subscription per person who signed up at
// amybo.org/zotero/sync/: their key, topic their own library (/users/<id>). Zotero sends
// {"event":"topicUpdated","topic":"/users/<id>","version":N} on every change there; about 30 seconds after the last of a
// burst, that person's normal `since` sync runs (src/zotero/sync.ts, runZoteroSync with userIds). The cron's daily full
// check (ZOTERO_SYNC_MINUTES = 1440) catches anything the stream missed.
//
// Off by default (Martin, 10 Dec 2026): the cron's adaptive polling does the job without an always-on object. Push runs
// only with ZOTERO_PUSH = "true"; until then the object is never created (workers/cron/index.ts does not touch it).
//
// What Zotero does, seen on the real stream on 9 Dec 2026:
// - On connecting it sends {"event":"connected","retry":10000}.
// - createSubscriptions answers {"event":"subscriptionsCreated","subscriptions":[...],"errors":[]}.
// - A key Zotero does not accept closes the WHOLE connection with code 4403 ("Invalid API key"). So keys are sent one
//   at a time and each answer awaited: a 4403 is then known to be that person's, they are left out of the next
//   connection, and their sync runs at once, where Zotero's 403 marks them revoked, drops the key and emails the admin
//   (as before). The others carry on after the reconnect.
// - createSubscriptions with an empty topic list widens a key to everything it can read (groups too), contrary to the
//   docs: never sent. Re-sending the same key and topic is a no-op that Zotero answers: that is the liveness check.
//
// Keeping it alive (https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/): an outbound
// WebSocket cannot hibernate, and keeps the object in memory for at most 15 minutes from when it opened; an idle object
// is evicted after 70-140 s. So an alarm fires every minute (the watchdog): it runs the syncs that are due, reconnects
// if the socket closed, picks up sign-ups and stops from D1, and every 2 minutes checks Zotero still answers. Keys are
// only ever held in memory here, never written to the object's storage.
import type { D1Database } from '@cloudflare/workers-types';
import { decryptKey } from './core';
import { type RunReport, runZoteroSync, type ZoteroEnv } from './sync';

export const STREAM_URL = 'https://stream.zotero.org';
/** Wait this long after the last change of a burst before syncing. */
export const DEBOUNCE_MS = 30_000;
/** ...but never longer than this after the first, so a long editing session still syncs. */
export const MAX_WAIT_MS = 3 * 60_000;
/** The watchdog alarm: under the 70 s after which an idle object may be evicted. */
export const WATCHDOG_MS = 60_000;
/**
 * Check Zotero still answers on the connection this often (a re-sent subscription). Measured 9 Dec 2026 with wrangler
 * dev: a connection left quiet for 10 minutes was found dead (1006) the moment it was next used, while one checked every
 * 2 to 2.5 minutes stayed up (node's client, which answers WebSocket pings, kept an idle one 11 minutes). So: often.
 * Each answer is one incoming message, 1/20 of a request: about 30 requests a day.
 */
export const PROBE_MS = 2 * 60_000;
/** No answer to a subscription or a check within this: the connection is taken as dead and made again. */
export const REPLY_MS = 30_000;
/** Reconnect delays: Zotero's "retry" (10 s), doubling, at most this. */
export const MAX_RECONNECT_MS = 10 * 60_000;
/** A key Zotero refused on the stream is left out of it for this long (its sync marks it revoked if Zotero refuses it there too). */
export const BAD_KEY_MS = 24 * 3_600_000;

export interface StreamSocket {
	/** Start delivering events (a Workers WebSocket from fetch); called once the listeners are in place. */
	accept?(): void;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: 'message', fn: (e: { data: unknown }) => void): void;
	addEventListener(type: 'close', fn: (e: { code: number; reason: string }) => void): void;
	addEventListener(type: 'error', fn: (e: unknown) => void): void;
}
export interface StreamStore {
	get<T>(key: string): Promise<T | undefined>;
	put(key: string, value: unknown): Promise<void>;
	setAlarm(at: number): Promise<void>;
}
export interface StreamDeps {
	env: ZoteroEnv;
	store: StreamStore;
	/** Open wss://stream.zotero.org (the Durable Object: fetch with Upgrade: websocket; accept() is called here). */
	connect: () => Promise<StreamSocket>;
	now?: () => number;
	/** The sync for these people (default runZoteroSync with userIds). */
	sync?: (userIds: number[]) => Promise<RunReport>;
	/** Where a line of what happened goes (default console.log). */
	say?: (line: string) => void;
}

/** A person's sync waiting to run: first change seen, run at. */
type Due = { first: number; at: number; why: string };
type Sub = { hash: string; key: string };
type Waiting = { userId: number; sentAt: number; resolve: (ok: boolean) => void };

const userTopic = (topic: unknown) => {
	const m = /^\/users\/(\d+)$/.exec(String(topic ?? ''));
	return m ? Number(m[1]) : null;
};
/** A person's topic: their personal library, or the private group they sync from (zotero_people.source). */
const topicOf = (userId: number, source: string | null | undefined) => `/${source || `users/${userId}`}`;

export class StreamCore {
	private readonly d: StreamDeps;
	private readonly now: () => number;
	private ws: StreamSocket | null = null;
	private opening: Promise<void> | null = null;
	private reconciling: Promise<void> | null = null;
	/** Subscribed on the open connection: user id -> key hash and key (memory only). */
	private subs = new Map<number, Sub>();
	/** Topic ("/users/<id>" or "/groups/<id>") to the person it is for. */
	private topics = new Map<string, number>();
	/** A subscription sent and not yet answered. */
	private waiting: Waiting | null = null;
	private retryMs = 10_000;
	private failures = 0;
	private nextConnectAt = 0;
	private connectedAt = 0;
	private lastHeard = 0;
	private probeAt = 0;
	private probeSent = 0;
	private probeNext = 0;
	/** What happened lately, for the status answer. */
	readonly events: { at: string; what: string }[] = [];

	constructor(d: StreamDeps) {
		this.d = d;
		this.now = d.now ?? Date.now;
	}
	private get env() {
		return this.d.env;
	}
	private get db(): D1Database {
		return this.d.env.DB;
	}
	/** Push only runs when the sync itself is configured and ZOTERO_PUSH = "true" (off by default since 10 Dec 2026). */
	get enabled() {
		return !!(this.env.ZOTERO_GROUP_KEY && this.env.ZOTERO_KEY_SECRET) && this.env.ZOTERO_PUSH === 'true';
	}
	get connected() {
		return !!this.ws && this.connectedAt > 0;
	}

	private note(what: string) {
		const line = { at: new Date(this.now()).toISOString(), what };
		this.events.push(line);
		if (this.events.length > 50) this.events.shift();
		(this.d.say ?? ((l: string) => console.log(l)))(`zotero stream ${line.at} ${what}`);
	}

	// ---------- the sync queue (in the object's storage, so a restart keeps it) ----------

	private async dues(): Promise<Record<string, Due>> {
		return (await this.d.store.get<Record<string, Due>>('due')) ?? {};
	}
	private async bad(): Promise<Record<string, number>> {
		return (await this.d.store.get<Record<string, number>>('bad')) ?? {};
	}
	/** Sync this person `delay` ms from now; a later change moves it later, up to MAX_WAIT_MS after the first. */
	async schedule(userId: number, why: string, delay = DEBOUNCE_MS) {
		const now = this.now();
		const due = await this.dues();
		const cur = due[userId];
		const first = cur?.first ?? now;
		due[userId] = { first, at: Math.min(now + delay, first + MAX_WAIT_MS), why: cur ? cur.why : why };
		await this.d.store.put('due', due);
		await this.arm();
	}

	/** Set the one alarm for whichever comes first: a due sync, a reconnect, or the watchdog. */
	private async arm() {
		if (!this.enabled) return;
		const now = this.now();
		let at = now + WATCHDOG_MS;
		for (const d of Object.values(await this.dues())) at = Math.min(at, d.at);
		if (!this.ws && this.nextConnectAt) at = Math.min(at, this.nextConnectAt);
		if (this.waiting) at = Math.min(at, this.waiting.sentAt + REPLY_MS);
		await this.d.store.setAlarm(Math.max(at, now + 1000));
	}

	// ---------- the connection ----------

	/** Connected and subscribed for everyone syncing, or on the way there. Called by the cron, the alarm and on start. */
	async ensure() {
		if (!this.enabled) {
			if (this.ws) this.drop('push switched off or not configured', 1000);
			return;
		}
		if (!this.ws && this.now() >= this.nextConnectAt) await this.open();
		if (this.connected) await this.reconcile();
		await this.arm();
	}

	private async open() {
		if (this.opening) return this.opening;
		this.opening = (async () => {
			let ws: StreamSocket;
			try {
				ws = await this.d.connect();
			} catch (e) {
				this.failed(`could not connect: ${(e as Error)?.message ?? e}`);
				return;
			}
			this.ws = ws;
			this.subs.clear();
			this.connectedAt = 0;
			this.lastHeard = this.now();
			let hello: () => void = () => {};
			const connected = new Promise<void>((r) => (hello = r));
			ws.addEventListener('message', (e) => this.message(ws, e.data, hello));
			ws.addEventListener('close', (e) => this.closed(ws, e.code, e.reason));
			ws.addEventListener('error', () => this.closed(ws, 1006, 'error'));
			ws.accept?.();
			let timer: ReturnType<typeof setTimeout> | null = null;
			await Promise.race([connected, new Promise((r) => (timer = setTimeout(r, REPLY_MS)))]);
			if (timer) clearTimeout(timer);
			if (this.ws === ws && !this.connectedAt) this.drop('no "connected" from Zotero', 4000);
		})().finally(() => (this.opening = null));
		return this.opening;
	}

	/** Close our side and forget the connection; reconnect later. */
	private drop(why: string, code = 1000) {
		const ws = this.ws;
		if (!ws) return;
		this.ws = null;
		try {
			ws.close(code, why.slice(0, 120));
		} catch {}
		this.failed(why);
	}

	private failed(why: string) {
		// A connection that held for a minute was fine: start the back-off again from Zotero's retry.
		if (this.connectedAt && this.now() - this.connectedAt > 60_000) this.failures = 0;
		this.ws = null;
		this.connectedAt = 0;
		this.subs.clear();
		if (this.waiting) {
			this.waiting.resolve(false);
			this.waiting = null;
		}
		this.failures++;
		const wait = Math.min(this.retryMs * 2 ** Math.max(0, this.failures - 1), MAX_RECONNECT_MS);
		this.nextConnectAt = this.now() + wait;
		this.note(`disconnected (${why}); reconnecting in ${Math.round(wait / 1000)} s`);
	}

	private closed(ws: StreamSocket, code: number, reason: string) {
		if (this.ws !== ws) return;
		const blamed = this.waiting?.userId;
		this.failed(`closed ${code}${reason ? ` ${reason}` : ''}`);
		// 4403: the key being subscribed was refused. Leave it out of the next connection and sync that person now, which
		// marks them revoked if Zotero refuses the key there too.
		if (code === 4403 && blamed != null) {
			this.failures = Math.max(0, this.failures - 1);
			this.nextConnectAt = this.now() + 1000;
			void this.refuse(blamed);
		} else void this.arm();
	}

	private async refuse(userId: number) {
		const bad = await this.bad();
		bad[userId] = this.now();
		await this.d.store.put('bad', bad);
		this.note(`Zotero refused user ${userId}'s key on the stream: syncing them now to check it`);
		await this.schedule(userId, 'key refused on the stream', 0);
	}

	private message(ws: StreamSocket, raw: unknown, hello: () => void) {
		if (this.ws !== ws) return;
		this.lastHeard = this.now();
		let m: Record<string, unknown>;
		try {
			m = JSON.parse(String(raw));
		} catch {
			return;
		}
		switch (m.event) {
			case 'connected':
				this.connectedAt = this.now();
				if (Number(m.retry) > 0) this.retryMs = Number(m.retry);
				this.note('connected');
				hello();
				return;
			case 'subscriptionsCreated': {
				this.probeAt = 0;
				const w = this.waiting;
				this.waiting = null;
				w?.resolve(!(Array.isArray(m.errors) && m.errors.length));
				return;
			}
			case 'topicUpdated': {
				const id = this.topics.get(String(m.topic)) ?? userTopic(m.topic);
				if (id == null || !this.subs.has(id)) return;
				this.note(`topicUpdated ${m.topic} version ${m.version}`);
				void this.schedule(id, `change at ${new Date(this.now()).toISOString()} (version ${m.version})`);
				return;
			}
			case 'topicRemoved': {
				// Lost access to their own library: most likely the key was deleted. Their sync finds out.
				const id = this.topics.get(String(m.topic)) ?? userTopic(m.topic);
				if (id == null || !this.subs.has(id)) return;
				this.note(`topicRemoved ${m.topic}`);
				void this.schedule(id, 'topic removed', 0);
				return;
			}
			default:
				return;
		}
	}

	/** Send one key's subscription and wait for Zotero's answer. */
	private subscribe(userId: number, key: string, topic = `/users/${userId}`): Promise<boolean> {
		const ws = this.ws;
		if (!ws || this.waiting) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			let done = false;
			const finish = (ok: boolean) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve(ok);
			};
			const timer = setTimeout(() => {
				if (this.waiting?.resolve === finish) this.waiting = null;
				finish(false);
			}, REPLY_MS);
			this.waiting = { userId, sentAt: this.now(), resolve: finish };
			try {
				ws.send(JSON.stringify({ action: 'createSubscriptions', subscriptions: [{ apiKey: key, topics: [topic] }] }));
			} catch {
				this.waiting = null;
				finish(false);
			}
		});
	}

	/** Bring the subscriptions into line with who is syncing in D1: add new sign-ups, remove those who stopped. */
	async reconcile() {
		if (this.reconciling) return this.reconciling;
		this.reconciling = this.reconcileNow().finally(() => (this.reconciling = null));
		return this.reconciling;
	}
	private async reconcileNow() {
		const rows = ((await this.db.prepare("SELECT user_id, key_hash, key_enc, source FROM zotero_people WHERE status IN ('active', 'no-collection') AND key_enc IS NOT NULL AND key_hash IS NOT NULL").all<{ user_id: number; key_hash: string; key_enc: string; source: string | null }>()).results ?? []);
		const want = new Map(rows.map((r) => [r.user_id, r]));
		// Stopped, revoked, or a new key: take the old subscription off.
		for (const [id, s] of [...this.subs]) {
			if (want.get(id)?.key_hash === s.hash) continue;
			this.subs.delete(id);
			try {
				this.ws?.send(JSON.stringify({ action: 'deleteSubscriptions', subscriptions: [{ apiKey: s.key }] }));
			} catch {}
			this.note(`unsubscribed user ${id}`);
		}
		const bad = await this.bad();
		let badChanged = false;
		for (const r of rows) {
			if (!this.connected || this.waiting) break;
			if (this.subs.get(r.user_id)?.hash === r.key_hash) continue;
			const refusedAt = bad[r.user_id];
			if (refusedAt && this.now() - refusedAt < BAD_KEY_MS) continue;
			if (refusedAt) {
				delete bad[r.user_id];
				badChanged = true;
			}
			let key: string;
			try {
				key = await decryptKey(this.env.ZOTERO_KEY_SECRET, r.key_enc);
			} catch {
				continue; // the cron's sync reports an undecryptable key
			}
			// TODO(push, off: ZOTERO_PUSH="false"): before turning push on, check the topics. A group key's topic is
			// /groups/<id>, which Zotero only accepts from a key that can read that group; the no-key groups (via 'amybo',
			// no key_enc, so not subscribed here) would need one subscription with the AMYBO account's key, listing its
			// groups' topics, and a removed or stopped group's topic dropped. Test against the real stream first.
			const topic = topicOf(r.user_id, r.source);
			const ok = await this.subscribe(r.user_id, key, topic);
			if (!ok) {
				if (this.connected) this.note(`no answer to user ${r.user_id}'s subscription`);
				break;
			}
			this.subs.set(r.user_id, { hash: r.key_hash, key });
			this.topics.set(topic, r.user_id);
			this.failures = 0;
			this.note(`subscribed user ${r.user_id}`);
			// Zotero: once connected, sync, so nothing that changed while not listening is missed.
			await this.schedule(r.user_id, 'subscribed', 2000);
		}
		if (badChanged) await this.d.store.put('bad', bad);
	}

	/** The liveness check: re-send one subscription (a no-op for Zotero); no answer within REPLY_MS means a dead line. */
	private async probe() {
		if (!this.connected || this.waiting || !this.subs.size) return;
		if (this.probeAt && this.now() - this.probeAt > REPLY_MS) return this.drop('no answer to the liveness check', 4000);
		if (this.now() - Math.max(this.lastHeard, this.probeSent) < PROBE_MS) return;
		const ids = [...this.subs.keys()];
		const id = ids[this.probeNext++ % ids.length];
		this.probeAt = this.probeSent = this.now();
		void this.subscribe(id, this.subs.get(id)!.key).then((ok) => {
			if (!ok) return;
			this.probeAt = 0;
			this.note(`liveness check answered (user ${id})`);
		});
	}

	// ---------- the alarm ----------

	/** Run the syncs that are due, then keep the connection. Every minute at least, while push is on. */
	async alarm() {
		if (!this.enabled) {
			this.drop('push switched off or not configured');
			return;
		}
		if (this.waiting && this.now() - this.waiting.sentAt > REPLY_MS) this.drop('no answer to a subscription', 4000);
		await this.runDue();
		await this.probe();
		await this.ensure();
	}

	async runDue() {
		const now = this.now();
		const due = await this.dues();
		const ready = Object.entries(due).filter(([, d]) => d.at <= now).map(([id]) => Number(id));
		if (!ready.length) return;
		const t0 = this.now();
		let r: RunReport;
		try {
			r = await (this.d.sync ?? ((ids) => runZoteroSync(this.env, { userIds: ids })))(ready);
		} catch (e) {
			this.note(`sync for ${ready.join(', ')} failed: ${(e as Error)?.message ?? e}; trying again in 5 minutes`);
			const later = await this.dues();
			for (const id of ready) if (later[id]) later[id] = { ...later[id], at: this.now() + 5 * 60_000 };
			await this.d.store.put('due', later);
			return;
		}
		const after = await this.dues();
		for (const id of ready) {
			const d = due[id];
			const p = r.people.find((x) => x.userId === id);
			// A change seen while this sync ran stays due; otherwise it is done, unless it ran out of budget or was locked out.
			if (after[id] && after[id].first !== d.first) continue;
			if (!r.ran && /locked|wait until/.test(r.why ?? '')) {
				after[id] = { ...d, at: this.now() + DEBOUNCE_MS };
				continue;
			}
			if (p && p.left > 0) {
				this.note(`synced user ${id} part-way (${d.why}): created ${p.created.length}, updated ${p.updated.length}, unchanged ${p.unchanged.length}; ${p.left} papers left, carrying on in 10 s; ${r.requests} requests`);
				after[id] = { first: d.first, at: this.now() + 10_000, why: d.why };
				continue;
			}
			delete after[id];
			const what = p ? `created ${p.created.length}, updated ${p.updated.length}, unchanged ${p.unchanged.length}, skipped ${p.skipped.length}, removed ${p.removed.length}, notes +${p.notesCreated}/~${p.notesUpdated}, highlights ${p.highlightNotes}, errors ${p.errors.length}, status ${p.status}` : (r.why ?? 'nothing to do');
			this.note(`synced user ${id} (${d.why}): ${what}; ${r.requests} requests; ${this.now() - d.first} ms after the first change, sync took ${this.now() - t0} ms${r.refused?.length ? `; dry run refused ${r.refused.length} writes: ${r.refused.join('; ')}` : ''}`);
		}
		await this.d.store.put('due', after);
	}

	/** What the object knows: for the cron's log and the tests. Never any key. */
	async status() {
		return {
			enabled: this.enabled,
			connected: this.connected,
			subscribed: [...this.subs.keys()],
			due: await this.dues(),
			refused: Object.keys(await this.bad()).map(Number),
			nextConnectAt: this.ws ? null : this.nextConnectAt || null,
			events: this.events.slice(-20),
		};
	}
}
