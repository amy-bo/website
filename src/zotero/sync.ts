// Zotero sync: the scheduled run (workers/cron). For each person who signed up at amybo.org/zotero/sync/, read what has
// changed in their My Library collection "AMYBO closed" since last time (Zotero library versions, `since`), and create or
// update its copy in the AMYBO group: details, creators, abstract, DOI, tags, child notes, and highlights and comments as
// a note. Never files or attachments: they are not read, and nothing is ever sent but item data.
//
// Rules (Martin, 9 Dec 2026):
// - One-time sign-up; it syncs until the person presses Stop or deletes the key at zotero.org (Zotero answers 403: the
//   person is marked revoked, their key is dropped, and the admin is told).
// - Every synced paper gets the tag "Closed Access".
// - An existing linked group copy (owl:sameAs on either side, as Martin's first 50 have from his drag) is updated, never
//   duplicated. The same DOI or title in the group without a link is reported and left alone.
// - A paper taken out of the collection keeps its group copy, which is no longer updated. A group copy someone deleted is
//   not made again. Nothing in the group is ever deleted by this code.
// - Writes carry If-Unmodified-Since-Version, so a change made in the group meanwhile is never overwritten blind.
import type { D1Database } from '@cloudflare/workers-types';
import { sendEmail } from '../../eventsandeye/src/email';
import { type Env as EventsEnv, notifyEmail } from '../../eventsandeye/src/env';
import { OutOfBudget, ZoteroClient, ZoteroHttpError, ZoteroPause, writeToken } from './api';
import {
	annotationsNote, type Annotation, COLLECTION_NAME, decryptKey, differs, findGroupCopy, type GroupEntry, groupKeysFromRelations, hashHex, canon,
	mapItem, mapNote, type Match, userItemUri, type ZoteroData,
} from './core';
import { dropIndex, getMeta, indexLookup, type ItemRow, itemRows, log, nowIso, parseJson, type PersonRow, putIndex, putItem, setMeta, updatePerson } from './db';

export interface ZoteroEnv extends EventsEnv {
	/** The AMYBO group library id (6719845). */
	ZOTERO_GROUP_ID?: string;
	/** A Zotero key with write access to the group (Martin's), as a Worker secret. Without it the sync does nothing. */
	ZOTERO_GROUP_KEY?: string;
	/** 32+ random characters, as a secret on both the Pages project and the cron Worker: encrypts people's keys at rest. */
	ZOTERO_KEY_SECRET?: string;
	/**
	 * Adaptive polling (the default): a person whose library changed within the last ZOTERO_ACTIVE_WINDOW_MINUTES (60) is
	 * checked every ZOTERO_ACTIVE_MINUTES (5), everyone else every ZOTERO_IDLE_MINUTES (60). A check with nothing changed
	 * is one request that Zotero answers 304.
	 */
	ZOTERO_ACTIVE_MINUTES?: string;
	ZOTERO_IDLE_MINUTES?: string;
	ZOTERO_ACTIVE_WINDOW_MINUTES?: string;
	/** Dormant: no activity for ZOTERO_DORMANT_AFTER_DAYS (7), checked every ZOTERO_DORMANT_MINUTES (360) instead. */
	ZOTERO_DORMANT_MINUTES?: string;
	ZOTERO_DORMANT_AFTER_DAYS?: string;
	/**
	 * Optional: one fixed interval for everyone instead of the adaptive schedule. With push on, the cron's check is only a
	 * backup: set 1440 (once a day).
	 */
	ZOTERO_SYNC_MINUTES?: string;
	/** "true" turns push on (the ZoteroStream Durable Object). Off unless set: the cron's adaptive polling alone. */
	ZOTERO_PUSH?: string;
	/** "true": read everything, write nothing (every non-GET refused before it leaves, and reported). For a first look. */
	ZOTERO_DRY_RUN?: string;
	/** Most Zotero requests in one run (default 35 on the free plan, 500 with PAID_PLAN=true). */
	ZOTERO_MAX_REQUESTS?: string;
	/** A group collection key new copies are filed in (default: none, so they are Unfiled, tagged Closed Access). */
	ZOTERO_GROUP_COLLECTION?: string;
	PAID_PLAN?: string;
}

type ZObj = { key: string; version: number; data: ZoteroData; meta?: { numChildren?: number } };
type Title = { key: string; title: string; groupKey?: string | null; how?: string };
export interface PersonReport {
	userId: number;
	name: string;
	status: string;
	created: Title[];
	updated: Title[];
	unchanged: Title[];
	skipped: (Title & { reason: string })[];
	removed: Title[];
	notesCreated: number;
	notesUpdated: number;
	highlightNotes: number;
	left: number;
	errors: string[];
}
export interface RunReport {
	ran: boolean;
	why?: string;
	requests: number;
	groupVersion?: number;
	people: PersonReport[];
	/** ZOTERO_DRY_RUN: the writes that were refused. */
	refused?: string[];
}

class GroupKeyError extends Error {}
class RevokedError extends Error {}
/** A write was refused with 412: the group changed since the index was read. */
class StaleIndex extends Error {}
const titleOf = (d: ZoteroData) => String(d.title || d.note || '(untitled)').replace(/<[^>]+>/g, '').slice(0, 160);
const groupId = (env: ZoteroEnv) => env.ZOTERO_GROUP_ID || '6719845';

async function notifyAdmin(env: ZoteroEnv, subject: string, lines: string[]) {
	try {
		const text = `${lines.join('\n\n')}\n`;
		await sendEmail(env, { to: notifyEmail(env), subject, text, html: lines.map((l) => `<p>${l.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`).join('') });
	} catch (e) {
		console.error('zotero: admin notification failed', e);
	}
}

/** Find a person's "AMYBO closed" collections: top-level ones first. */
export async function findCollections(client: ZoteroClient, userId: number, key: string): Promise<{ key: string; name: string; top: boolean }[]> {
	const all = await client.getAll<{ key: string; data: { name: string; parentCollection?: string | false } }>(`/users/${userId}/collections?format=json`, key);
	return (all?.items ?? [])
		.filter((c) => c.data.name.trim().toLowerCase() === COLLECTION_NAME.toLowerCase())
		.map((c) => ({ key: c.key, name: c.data.name, top: !c.data.parentCollection }))
		.sort((a, b) => Number(b.top) - Number(a.top));
}

/** The cron's schedule: how often a person is checked, from when their library last changed. */
export interface Schedule {
	activeMs: number;
	idleMs: number;
	windowMs: number;
	dormantMs: number;
	dormantAfterMs: number;
	/** ZOTERO_SYNC_MINUTES: one interval for everyone (the adaptive schedule off). */
	fixedMs: number | null;
}
const posNum = (v: string | undefined, d: number) => {
	const n = Number(v);
	return v != null && v !== '' && Number.isFinite(n) && n > 0 ? n : d;
};
export function schedule(env: ZoteroEnv): Schedule {
	return {
		activeMs: posNum(env.ZOTERO_ACTIVE_MINUTES, 5) * 60_000,
		idleMs: posNum(env.ZOTERO_IDLE_MINUTES, 60) * 60_000,
		windowMs: posNum(env.ZOTERO_ACTIVE_WINDOW_MINUTES, 60) * 60_000,
		dormantMs: posNum(env.ZOTERO_DORMANT_MINUTES, 360) * 60_000,
		dormantAfterMs: posNum(env.ZOTERO_DORMANT_AFTER_DAYS, 7) * 86_400_000,
		fixedMs: env.ZOTERO_SYNC_MINUTES ? posNum(env.ZOTERO_SYNC_MINUTES, 60) * 60_000 : null,
	};
}
/** Active: the library changed less than the window ago (at exactly the window, idle). */
export const isActive = (s: Schedule, lastChangeAt: number | null | undefined, now: number) => lastChangeAt != null && lastChangeAt > 0 && now - lastChangeAt < s.windowMs;
/** Dormant: no activity for the dormant period (at exactly that, dormant). No activity known at all: not dormant. */
export const isDormant = (s: Schedule, lastChangeAt: number | null | undefined, now: number) => lastChangeAt != null && lastChangeAt > 0 && now - lastChangeAt >= s.dormantAfterMs;
/** Milliseconds until a person's next check: 5 minutes active, hourly idle, 6-hourly dormant (the defaults). */
export const intervalMs = (s: Schedule, lastChangeAt: number | null | undefined, now: number) =>
	s.fixedMs ?? (isActive(s, lastChangeAt, now) ? s.activeMs : isDormant(s, lastChangeAt, now) ? s.dormantMs : s.idleMs);

export interface RunOptions {
	fetch?: typeof fetch;
	now?: () => number;
	/** Process people even if not due (the dry run). */
	all?: boolean;
	budget?: number;
	/** Only these people, due or not (a push from the Zotero stream). */
	userIds?: number[];
}

/** How long one run may hold the run lock before another may take it (a run cut off mid-way frees it this way). */
export const LOCK_MS = 10 * 60_000;

/**
 * One run at a time: the cron's backup check and a push from the stream must never sync the same person at once (two
 * runs could both create the same group copy). The lock is a zotero_meta row holding its expiry time.
 */
export async function takeLock(db: D1Database, now: number): Promise<string | null> {
	const until = String(now + LOCK_MS);
	const row = await db
		.prepare("INSERT INTO zotero_meta (name, value) VALUES ('run_lock', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value WHERE CAST(zotero_meta.value AS INTEGER) < ? RETURNING value")
		.bind(until, now)
		.first<{ value: string }>();
	return row?.value === until ? until : null;
}
export async function dropLock(db: D1Database, token: string) {
	await db.prepare("DELETE FROM zotero_meta WHERE name = 'run_lock' AND value = ?").bind(token).run();
}

/** One scheduled run. Cheap when nobody is due: no Zotero request at all. */
export async function runZoteroSync(env: ZoteroEnv, o: RunOptions = {}): Promise<RunReport> {
	const now = o.now ?? Date.now;
	const report: RunReport = { ran: false, requests: 0, people: [] };
	if (!env.ZOTERO_GROUP_KEY || !env.ZOTERO_KEY_SECRET) return { ...report, why: 'not configured (ZOTERO_GROUP_KEY, ZOTERO_KEY_SECRET)' };
	const db = env.DB;
	const pause = Number((await getMeta(db, 'pause_until')) ?? 0);
	if (pause > now()) return { ...report, why: `Zotero asked us to wait until ${new Date(pause).toISOString()}` };
	if (await getMeta(db, 'group_error')) return { ...report, why: 'the group key failed; fix ZOTERO_GROUP_KEY, then delete zotero_meta group_error' };
	const ids = (o.userIds ?? []).filter((n) => Number.isInteger(n));
	if (o.userIds && !ids.length) return { ...report, why: 'nobody named' };
	const which = o.userIds ? `AND user_id IN (${ids.map(() => '?').join(', ')})` : o.all ? '' : 'AND next_due <= ?';
	// At most 20 people a run: those whose library changed within the active window first, then the longest overdue.
	const activeSince = now() - schedule(env).windowMs;
	const people = (
		await db.prepare(`SELECT * FROM zotero_people WHERE status IN ('active', 'no-collection') AND key_enc IS NOT NULL ${which} ORDER BY (COALESCE(last_change_at, 0) > ?) DESC, next_due LIMIT 20`)
			.bind(...(o.userIds ? ids : o.all ? [] : [now()]), activeSince)
			.all<PersonRow>()
	).results ?? [];
	if (!people.length) return { ...report, why: o.userIds ? 'nobody named is syncing' : 'nobody due' };
	const lock = await takeLock(db, now());
	if (!lock) return { ...report, why: 'locked: another run is under way' };

	const budget = o.budget ?? (Number(env.ZOTERO_MAX_REQUESTS) || (env.PAID_PLAN === 'true' ? 500 : 35));
	const client = new ZoteroClient({ fetch: o.fetch, budget, now, dryRun: env.ZOTERO_DRY_RUN === 'true' });
	const run = new Run(env, client, now);
	report.ran = true;
	try {
		await run.refreshIndex();
		for (const p of people) {
			if (client.spent) break;
			report.people.push(await run.person(p));
		}
	} catch (e) {
		if (e instanceof ZoteroPause) await setMeta(db, 'pause_until', String(e.untilMs));
		else if (e instanceof GroupKeyError) {
			await setMeta(db, 'group_error', e.message);
			await log(db, null, 'group-key-failed', e.message);
			await notifyAdmin(env, 'Zotero sync stopped: the group key failed', [
				`The AMYBO group key (ZOTERO_GROUP_KEY) was refused by Zotero: ${e.message}`,
				'Nothing is synced until it is fixed. Make a new key with write access to the AMYBO group at https://www.zotero.org/settings/keys/new, put it in the secret, then delete the group_error row from zotero_meta.',
			]);
		} else if (!(e instanceof OutOfBudget)) throw e;
	} finally {
		if (client.backoffUntil > now()) await setMeta(db, 'pause_until', String(client.backoffUntil));
		await dropLock(db, lock);
	}
	report.requests = client.used;
	if (client.dryRun) report.refused = client.refused;
	report.groupVersion = run.groupVersion;
	return report;
}

class Run {
	groupVersion = 0;
	readonly db: D1Database;
	readonly G: string;
	readonly look: ReturnType<typeof indexLookup>;
	readonly env: ZoteroEnv;
	readonly client: ZoteroClient;
	readonly now: () => number;
	constructor(env: ZoteroEnv, client: ZoteroClient, now: () => number) {
		this.env = env;
		this.client = client;
		this.now = now;
		this.db = env.DB;
		this.G = groupId(env);
		this.look = indexLookup(env.DB);
	}

	private async group<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (e) {
			if (e instanceof ZoteroHttpError && (e.status === 403 || e.status === 401)) throw new GroupKeyError(e.message);
			throw e;
		}
	}

	/** Bring the group index up to date (`since` the version it is complete to). */
	async refreshIndex() {
		const gk = this.env.ZOTERO_GROUP_KEY!;
		const since = Number((await getMeta(this.db, 'group_version')) ?? 0);
		const r = await this.group(() => this.client.getAll<ZObj>(`/groups/${this.G}/items?since=${since}&format=json&includeTrashed=1&itemType=-attachment`, gk, { ifModifiedSince: since || undefined }));
		if (!r) {
			this.groupVersion = since;
			return;
		}
		await putIndex(this.db, r.items);
		if (since) {
			const del = await this.group(() => this.client.get<{ items?: string[] }>(`/groups/${this.G}/deleted?since=${since}`, gk));
			if (del.data?.items?.length) await dropIndex(this.db, del.data.items);
		}
		this.groupVersion = r.version ?? since;
		await setMeta(this.db, 'group_version', String(this.groupVersion));
	}

	async person(p: PersonRow): Promise<PersonReport> {
		const rep: PersonReport = { userId: p.user_id, name: p.display_name || p.username || String(p.user_id), status: p.status, created: [], updated: [], unchanged: [], skipped: [], removed: [], notesCreated: 0, notesUpdated: 0, highlightNotes: 0, left: 0, errors: [] };
		const sched = schedule(this.env);
		// When to check again: from the last change known (moved on below when Zotero reports one).
		// Activity: the last change (or wake); before any, signing up counts, so nobody is dormant from the start.
		let lastChange = p.last_change_at ?? (Date.parse(p.created_at) || null);
		const nextDue = () => this.now() + intervalMs(sched, lastChange, this.now());
		let key: string;
		try {
			key = await decryptKey(this.env.ZOTERO_KEY_SECRET, p.key_enc!);
		} catch (e) {
			rep.errors.push('the stored key cannot be decrypted (was ZOTERO_KEY_SECRET changed?)');
			await updatePerson(this.db, p.user_id, { last_error: rep.errors[0], next_due: nextDue() });
			return rep;
		}
		const user = async <T>(fn: () => Promise<T>): Promise<T> => {
			try {
				return await fn();
			} catch (e) {
				if (e instanceof ZoteroHttpError && (e.status === 403 || e.status === 401)) throw new RevokedError(e.message);
				throw e;
			}
		};
		let pending = parseJson<string[]>(p.pending, []);
		let target = p.target_version;
		try {
			// The collection: found again if it was renamed, deleted or made after signing up.
			let ck = p.collection_key;
			if (!ck || p.status === 'no-collection') {
				const found = await user(() => findCollections(this.client, p.user_id, key));
				if (!found.length) {
					rep.status = 'no-collection';
					await updatePerson(this.db, p.user_id, { status: 'no-collection', collection_key: null, next_due: nextDue(), last_error: `no "${COLLECTION_NAME}" collection` });
					return rep;
				}
				ck = found[0].key;
				await updatePerson(this.db, p.user_id, { status: 'active', collection_key: ck, last_error: null });
				rep.status = 'active';
			}
			const U = `/users/${p.user_id}`;
			// The person's mapped papers are read from D1 only once Zotero has reported a change (or work is pending): a
			// check that Zotero answers 304 reads no item rows at all.
			let rows = new Map<string, ItemRow>();

			if (!pending.length) {
				const since = p.lib_version || 0;
				let changed: { items: ZObj[]; version: number | null } | null;
				try {
					changed = await user(() => this.client.getAll<ZObj>(`${U}/collections/${ck}/items?since=${since}&format=json`, key, { ifModifiedSince: since || undefined }));
				} catch (e) {
					if (e instanceof ZoteroHttpError && e.status === 404) {
						await updatePerson(this.db, p.user_id, { status: 'no-collection', collection_key: null, next_due: this.now() + 5 * 60_000 });
						rep.status = 'no-collection';
						return rep;
					}
					throw e;
				}
				if (!changed) {
					await updatePerson(this.db, p.user_id, { next_due: nextDue(), last_ok_at: nowIso(), last_error: null });
					return rep;
				}
				// 200: the library version went up. The person is now checked every ZOTERO_ACTIVE_MINUTES for the next hour
				// (ZOTERO_ACTIVE_WINDOW_MINUTES); each change starts the hour again.
				lastChange = this.now();
				await updatePerson(this.db, p.user_id, { last_change_at: lastChange });
				rows = await itemRows(this.db, p.user_id);
				const keysRes = await user(() => this.client.get<string>(`${U}/collections/${ck}/items/top?format=keys`, key));
				const members = new Set(String(keysRes.data).split(/\s+/).filter(Boolean));
				const affected = new Set<string>();
				for (const k of members) {
					const r = rows.get(k);
					if (!r || r.state === 'removed') affected.add(k);
				}
				for (const o of changed.items) {
					const parent = typeof o.data.parentItem === 'string' ? o.data.parentItem : o.key;
					if (members.has(parent)) affected.add(parent);
				}
				if (since) {
					// Highlights sit on an attachment, a level below the paper; deleted children change the paper's notes.
					const childOwner = new Map<string, string>();
					for (const r of rows.values()) for (const c of parseJson<string[]>(r.children, [])) childOwner.set(c, r.source_key);
					const ann = await user(() => this.client.getAll<ZObj>(`${U}/items?since=${since}&itemType=annotation&format=json`, key));
					for (const a of ann?.items ?? []) {
						const owner = childOwner.get(String(a.data.parentItem));
						if (owner && members.has(owner)) affected.add(owner);
					}
					const del = await user(() => this.client.get<{ items?: string[] }>(`${U}/deleted?since=${since}`, key));
					for (const k of del.data?.items ?? []) {
						const owner = childOwner.get(k);
						if (owner && members.has(owner)) affected.add(owner);
					}
				}
				// Taken out of the collection (or deleted): the group copy stays, no longer updated.
				for (const r of rows.values()) {
					if ((r.state === 'synced' || r.state === 'skipped') && !members.has(r.source_key)) {
						await putItem(this.db, { ...r, state: 'removed', removed_at: nowIso() });
						await log(this.db, p.user_id, 'removed', `${r.source_key} ${r.title ?? ''} (group copy ${r.group_key ?? 'none'} kept, no longer updated)`);
						rep.removed.push({ key: r.source_key, title: r.title ?? '', groupKey: r.group_key });
					}
				}
				pending = [...affected];
				target = changed.version ?? keysRes.version ?? since;
				await updatePerson(this.db, p.user_id, { pending: JSON.stringify(pending), target_version: target });
			} else rows = await itemRows(this.db, p.user_id);

			// The papers to sync, 25 at a time. One that fails is tried again next run; the others carry on.
			const retry: string[] = [];
			while (pending.length && !this.client.spent) {
				const batch = pending.slice(0, 25);
				const got = await user(() => this.client.get<ZObj[]>(`${U}/items?itemKey=${batch.join(',')}&format=json`, key));
				const byKey = new Map((Array.isArray(got.data) ? got.data : []).map((o) => [o.key, o]));
				for (const k of batch) {
					const src = byKey.get(k);
					try {
						if (src && !src.data.deleted && !src.data.parentItem) await this.item(p, key, src, rows.get(k), rep, user);
					} catch (e) {
						if (e instanceof RevokedError || e instanceof OutOfBudget || e instanceof ZoteroPause || e instanceof GroupKeyError) throw e;
						const msg = `${k}: ${String((e as Error)?.message ?? e)}`;
						rep.errors.push(msg);
						await log(this.db, p.user_id, 'error', msg);
						retry.push(k);
					}
					pending = pending.filter((x) => x !== k);
					await updatePerson(this.db, p.user_id, { pending: JSON.stringify([...pending, ...retry]) });
					if (this.client.spent) break;
				}
			}
			rep.left = pending.length + retry.length;
			if (pending.length) {
				await updatePerson(this.db, p.user_id, { pending: JSON.stringify([...pending, ...retry]), next_due: this.now() });
			} else if (retry.length) {
				await updatePerson(this.db, p.user_id, { pending: JSON.stringify(retry), next_due: nextDue(), last_error: rep.errors[0].slice(0, 500) });
			} else {
				await updatePerson(this.db, p.user_id, { pending: null, lib_version: target ?? p.lib_version, target_version: null, next_due: nextDue(), last_ok_at: nowIso(), last_error: null });
			}
		} catch (e) {
			rep.left = pending.length;
			if (e instanceof RevokedError) {
				rep.status = 'revoked';
				await updatePerson(this.db, p.user_id, { status: 'revoked', stop_reason: `Zotero refused the key: ${e.message}`, key_enc: null, key_hash: null, wake_hash: null, pending: null });
				await log(this.db, p.user_id, 'revoked', e.message);
				await notifyAdmin(this.env, `Zotero sync stopped for ${rep.name}`, [
					`Zotero refused ${rep.name}'s key (user ${p.user_id}): ${e.message}.`,
					'Most likely they deleted it at zotero.org/settings/keys, which stops the sync. Their key has been dropped; what is already in the AMYBO group stays. Nothing to do unless they meant to keep syncing: then they paste a new key at https://amybo.org/zotero/sync/.',
				]);
				return rep;
			}
			if (e instanceof OutOfBudget || e instanceof ZoteroPause || e instanceof GroupKeyError) {
				await updatePerson(this.db, p.user_id, { pending: pending.length ? JSON.stringify(pending) : p.pending, next_due: this.now() });
				throw e;
			}
			rep.errors.push(String((e as Error)?.message ?? e));
			await updatePerson(this.db, p.user_id, { last_error: rep.errors[0].slice(0, 500), next_due: nextDue(), pending: pending.length ? JSON.stringify(pending) : null });
			await log(this.db, p.user_id, 'error', rep.errors[0]);
		}
		return rep;
	}

	/** One paper: find or make its group copy, then its notes and its highlights note. */
	private async item(p: PersonRow, key: string, src: ZObj, row: ItemRow | undefined, rep: PersonReport, user: <T>(fn: () => Promise<T>) => Promise<T>) {
		const U = `/users/${p.user_id}`;
		const title = titleOf(src.data);
		const base: ItemRow = row ?? { user_id: p.user_id, source_key: src.key, group_key: null, state: 'synced', reason: null, title, notes: null, annot_note: null, children: null, pushed_tags: null, payload_hash: null, synced_at: null, removed_at: null };
		if (src.data.itemType === 'attachment' || src.data.itemType === 'annotation') {
			await putItem(this.db, { ...base, state: 'skipped', reason: 'a file on its own: nothing but the file to share', title });
			rep.skipped.push({ key: src.key, title, reason: 'file only' });
			return;
		}
		// Children: notes are copied; attachments are only looked into for highlights and comments, never sent.
		const children = src.meta?.numChildren === 0 ? [] : (await user(() => this.client.getAll<ZObj>(`${U}/items/${src.key}/children?format=json`, key)))?.items ?? [];
		const notes = children.filter((c) => c.data.itemType === 'note' && !c.data.deleted);
		const annotations: Annotation[] = [];
		for (const a of children.filter((c) => c.data.itemType === 'attachment' && (c.meta?.numChildren ?? 0) > 0)) {
			const an = await user(() => this.client.getAll<ZObj>(`${U}/items/${a.key}/children?format=json`, key));
			for (const x of an?.items ?? []) if (x.data.itemType === 'annotation') annotations.push(x as Annotation);
		}
		const childKeys = children.map((c) => c.key);

		const pushed = row?.pushed_tags ? parseJson<string[]>(row.pushed_tags, []) : null;
		const srcTags = (src.data.tags ?? []).map((t) => t.tag.trim()).filter(Boolean);
		let groupKey = '';
		for (let attempt = 0; ; attempt++) {
			const match: Match = await findGroupCopy(src, p.user_id, this.G, this.look, row?.group_key);
			if (match.kind === 'group-deleted') {
				await putItem(this.db, { ...base, state: 'group-deleted', reason: 'the group copy was deleted in the group: not made again', title, children: JSON.stringify(childKeys) });
				rep.skipped.push({ key: src.key, title, reason: `group copy ${match.groupKey} was deleted in the group`, groupKey: match.groupKey });
				return;
			}
			if (match.kind === 'same-doi' || match.kind === 'same-title') {
				const reason = `already in the group as ${match.entry.key} (same ${match.kind === 'same-doi' ? 'DOI' : 'title and year'}) but not linked: left alone`;
				if (row?.reason !== reason) await log(this.db, p.user_id, 'skipped', `${src.key} ${title}: ${reason}`);
				await putItem(this.db, { ...base, state: 'skipped', reason, title, children: JSON.stringify(childKeys) });
				rep.skipped.push({ key: src.key, title, reason, groupKey: match.entry.key });
				return;
			}
			try {
				if (match.kind === 'none') {
					const payload = mapItem(src, { userId: p.user_id, newCollection: this.env.ZOTERO_GROUP_COLLECTION || undefined });
					groupKey = (await this.create([payload]))[0];
					rep.created.push({ key: src.key, title, groupKey });
					await log(this.db, p.user_id, 'created', `${src.key} -> ${groupKey} ${title}`);
				} else {
					const entry = match.entry;
					groupKey = entry.key;
					const payload = mapItem(src, { userId: p.user_id, existing: entry.data, pushedTags: pushed });
					if (differs(payload, entry.data)) {
						await this.put(entry, payload);
						rep.updated.push({ key: src.key, title, groupKey, how: match.kind });
					} else rep.unchanged.push({ key: src.key, title, groupKey, how: match.kind });
				}
				break;
			} catch (e) {
				// The group changed since the index was read (someone may have just added this paper by hand): read the
				// changes and decide again, once.
				if (e instanceof StaleIndex && attempt === 0) {
					await this.refreshIndex();
					continue;
				}
				throw e;
			}
		}
		// Saved before the notes, so a run cut short part way never makes the paper twice.
		const noteMap = parseJson<Record<string, string>>(row?.notes, {});
		await putItem(this.db, { ...base, group_key: groupKey, state: 'synced', reason: null, title, children: JSON.stringify(childKeys), pushed_tags: JSON.stringify(srcTags), synced_at: nowIso(), removed_at: null, notes: JSON.stringify(noteMap) });

		// Child notes, matched the same three ways as papers.
		const creates: { src: string; payload: ZoteroData }[] = [];
		for (const n of notes) {
			let existing: GroupEntry | undefined;
			const mapped = noteMap[n.key];
			if (mapped) {
				existing = await this.look.byKey(mapped);
				if (!existing || existing.trashed) continue; // deleted in the group: not made again
			}
			for (const gk of existing ? [] : groupKeysFromRelations(n.data.relations, this.G)) {
				const e = await this.look.byKey(gk);
				if (e && !e.trashed) { existing = e; break; }
			}
			if (!existing) existing = (await this.look.bySameAs(userItemUri(p.user_id, n.key))).find((e) => !e.trashed);
			if (existing) {
				noteMap[n.key] = existing.key;
				const payload = mapNote(n, existing.parent ?? groupKey, { userId: p.user_id, existing: existing.data });
				if (differs(payload, existing.data)) {
					await this.put(existing, payload);
					rep.notesUpdated++;
				}
			} else creates.push({ src: n.key, payload: mapNote(n, groupKey, { userId: p.user_id }) });
		}
		if (creates.length) {
			const keys = await this.create(creates.map((c) => c.payload));
			creates.forEach((c, i) => (noteMap[c.src] = keys[i]));
			rep.notesCreated += creates.length;
		}

		// Highlights and comments, as one note.
		let annotNote = row?.annot_note ?? null;
		const html = annotationsNote(annotations, p.display_name || p.username || 'a member');
		if (html) {
			const payload: ZoteroData = { itemType: 'note', parentItem: groupKey, note: html, tags: [], collections: [], relations: {} };
			const existing = annotNote ? await this.look.byKey(annotNote) : undefined;
			if (existing && !existing.trashed) {
				const next = { ...payload, tags: existing.data.tags ?? [], relations: existing.data.relations ?? {} };
				if (differs(next, existing.data)) {
					await this.put(existing, next);
					rep.highlightNotes++;
				}
			} else if (!annotNote) {
				annotNote = (await this.create([payload]))[0];
				rep.highlightNotes++;
			}
		}
		await putItem(this.db, { ...base, group_key: groupKey, state: 'synced', reason: null, title, children: JSON.stringify(childKeys), pushed_tags: JSON.stringify(srcTags), synced_at: nowIso(), removed_at: null, notes: JSON.stringify(noteMap), annot_note: annotNote, payload_hash: await hashHex(canon(src.data)) });
	}

	/** POST new objects to the group, only if the group has not changed since the index was read (else StaleIndex). */
	private async create(payloads: ZoteroData[]): Promise<string[]> {
		const gk = this.env.ZOTERO_GROUP_KEY!;
		let r;
		try {
			r = await this.group(() =>
				this.client.request<{ successful?: Record<string, ZObj>; success?: Record<string, string>; failed?: Record<string, { code: number; message: string }> }>('POST', `/groups/${this.G}/items`, gk, {
					body: payloads,
					headers: { 'If-Unmodified-Since-Version': String(this.groupVersion), 'Zotero-Write-Token': writeToken() },
				}),
			);
		} catch (e) {
			if (e instanceof ZoteroHttpError && e.status === 412) throw new StaleIndex(e.message);
			throw e;
		}
		const failed = Object.values(r.data?.failed ?? {});
		if (failed.length) throw new Error(`Zotero refused a new group item: ${failed[0].code} ${failed[0].message}`);
		if (r.version) this.groupVersion = r.version;
		const keys = payloads.map((_, i) => r.data?.successful?.[String(i)]?.key ?? r.data?.success?.[String(i)]);
		if (keys.some((k) => !k)) throw new Error('Zotero did not return a key for a new group item');
		await putIndex(this.db, payloads.map((pl, i) => {
			const s = r.data?.successful?.[String(i)];
			return { key: keys[i]!, version: s?.version ?? this.groupVersion, data: s?.data ?? { ...pl, key: keys[i]! } };
		}));
		await setMeta(this.db, 'group_version', String(this.groupVersion));
		return keys as string[];
	}

	/** Replace one group object, only if it is still the version the index holds. */
	private async put(entry: GroupEntry, payload: ZoteroData) {
		const gk = this.env.ZOTERO_GROUP_KEY!;
		try {
			const r = await this.group(() =>
				this.client.request('PUT', `/groups/${this.G}/items/${entry.key}`, gk, { body: { ...payload, key: entry.key, version: entry.version }, headers: { 'If-Unmodified-Since-Version': String(entry.version) } }),
			);
			const v = r.version ?? entry.version + 1;
			this.groupVersion = Math.max(this.groupVersion, v);
			await putIndex(this.db, [{ key: entry.key, version: v, data: { ...entry.data, ...payload, key: entry.key, version: v } }]);
		} catch (e) {
			// Changed in the group meanwhile: the next run reads it again and tries then.
			if (e instanceof ZoteroHttpError && e.status === 412) throw new StaleIndex(`${entry.key} changed in the group meanwhile`);
			throw e;
		}
	}
}
