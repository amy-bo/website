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
//   not made again. Nothing in the group is ever deleted by this code but what it made itself: its highlights note on a
//   paper that has no highlights left, and the fix-it note in a group that has been put right.
// - Writes carry If-Unmodified-Since-Version, so a change made in the group meanwhile is never overwritten blind.
import type { D1Database } from '@cloudflare/workers-types';
import { sendEmail } from '../../eventsandeye/src/email';
import { type Env as EventsEnv, notifyEmail } from '../../eventsandeye/src/env';
import { DryRunRefused, OutOfBudget, ZoteroClient, ZoteroHttpError, ZoteroPause, writeToken } from './api';
import {
	annotationsNote, type Annotation, COLLECTION_NAME, decryptKey, differs, findGroupCopy, type GroupEntry, groupKeysFromRelations, hashHex, canon,
	isGroupSource, mapItem, mapNote, type Match, sourceItemUri, type ZoteroData,
} from './core';
import { type FolderTree, fileInto, findFolderByName, folderTree, matchFolder, pathUnder, readPath, subtree } from './folders';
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
	/** "false": do not look for groups shared with the AMYBO account (the no-key way). */
	ZOTERO_DISCOVER?: string;
	/**
	 * The AMYBO Zotero account's user name (the no-key way). Empty (the default): no-key way off. Groups are looked for,
	 * and synced, only while ZOTERO_GROUP_KEY belongs to the account of this name.
	 */
	ZOTERO_AMYBO_ACCOUNT?: string;
	/** Most D1 queries one run starts work after (default 700; a Workers Paid invocation may make 1,000). */
	ZOTERO_MAX_D1?: string;
	/**
	 * A group collection key copies of papers sitting directly in AMYBO closed (no sub-folder) are filed in (default:
	 * none, so they are Unfiled, tagged Closed Access). Papers in sub-folders go to the matching group folder.
	 */
	ZOTERO_GROUP_COLLECTION?: string;
	/** The one group folder papers whose sub-folder has no match go into (made once if missing; found by name). */
	ZOTERO_INCOMING_COLLECTION?: string;
	PAID_PLAN?: string;
}

type ZObj = { key: string; version: number; data: ZoteroData; meta?: { numChildren?: number; createdByUser?: { id?: number; username?: string; name?: string } } };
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
	/** Folder paths under AMYBO closed with no full match in the group (papers filed in Incoming, or an ancestor). */
	unmatched: string[];
	left: number;
	errors: string[];
	/** Papers given up on this run after MAX_TRIES failures. */
	failed?: string[];
	/** This person's share of the run's requests ran out; the rest carries on next run. */
	outOfBudget?: boolean;
}
export interface RunReport {
	ran: boolean;
	why?: string;
	requests: number;
	groupVersion?: number;
	people: PersonReport[];
	/** D1 queries this run made. */
	d1?: number;
	/** Groups shared with the AMYBO account, when this run looked (at most hourly). */
	discovered?: Discovery;
	/** ZOTERO_DRY_RUN: the writes that were refused. */
	refused?: string[];
}

class GroupKeyError extends Error {}
/** A no-key group the AMYBO account can no longer read: removed from it, or the group was deleted. */
class LeftError extends Error {}
/** No-key rows the hourly look leaves alone, whatever the group's settings (see migration 0022). */
const NOT_MEMBER = 'the owner is not a member of the AMYBO group';
const STICKY = new Set(['stopped', 'blocked', 'covered', 'revoked']);
/** How often the AMYBO account's groups are listed. */
export const DISCOVER_MS = 60 * 60_000;
export interface Discovery {
	groups: number;
	syncing: number[];
	added: number[];
	/** noteError: null if the note telling the owner how to fix it is in their group, else why it is not. */
	refused: { id: number; name: string; why: string; noteError?: string | null }[];
	/** Groups whose owner is not in the AMYBO group: not synced, nothing left in them; the admin told once each. */
	outsiders: { id: number; name: string; owner: number | null; ownerName: string | null }[];
	left: number[];
}
/** What /groups/<id> and /users/<id>/groups say about a group (the parts the sync looks at). */
export interface GroupData { name?: string; owner?: number; type?: string; libraryReading?: string; libraryEditing?: string; fileEditing?: string; members?: number[]; admins?: number[] }
/** Anyone in the group other than its owner and the AMYBO account (amyboUid; 0 or absent if not known). */
export function otherMembers(d: GroupData, amyboUid?: number): number[] {
	const ok = new Set([d.owner, amyboUid].filter((x): x is number => typeof x === 'number' && x > 0));
	return [...new Set([...(d.members ?? []), ...(d.admins ?? [])].filter((x) => typeof x === 'number' && !ok.has(x)))];
}
/** Everyone in the AMYBO group: its owner, admins and members. */
export function amyboMembers(d: GroupData): Set<number> {
	return new Set([d.owner, ...(d.admins ?? []), ...(d.members ?? [])].filter((x): x is number => typeof x === 'number' && x > 0));
}
/** What is wrong with a no-key group, as groupGate finds it. */
export type GateProblem = 'public' | 'files' | 'members';
const GATE_WHY: Record<GateProblem, string> = {
	public: 'is public (in Library Settings, set Group Type to Private and Library Reading to Any group member)',
	files: 'allows files (in Library Settings, set File Editing to "No group file storage")',
	members: 'has other members in it (only the owner and the AMYBO account may be in it)',
};
/** groupGate's findings one by one (none: fine). */
export function groupProblems(d: GroupData, amyboUid?: number): GateProblem[] {
	const out: GateProblem[] = [];
	if (d.type !== 'Private' || d.libraryReading !== 'members') out.push('public');
	if (d.fileEditing !== 'none') out.push('files');
	if (otherMembers(d, amyboUid).length) out.push('members');
	return out;
}
/**
 * Whether a group shared with the AMYBO account (the no-key way) may be synced, from /users/<id>/groups' data: Group
 * Type Private, library readable by members only, File Editing "No group file storage" (fileEditing "none"), so no PDF is ever stored in
 * it on zotero.org, and nobody in it but its owner and the AMYBO account (anyone else's papers would be shared as the
 * owner's). Null if fine, else what to change.
 */
export function groupGate(d: GroupData, amyboUid?: number): string | null {
	const why = groupProblems(d, amyboUid).map((p) => GATE_WHY[p]);
	return why.length ? why.join(' and ') : null;
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const NOTE_FIX: Record<GateProblem, (settings: string, account: string) => string> = {
	public: (s) => `In <a href="${s}/library">Library Settings</a>, set Group Type to Private and Library Reading to Any group member.`,
	files: (s) => `In <a href="${s}/library">Library Settings</a>, set File Editing to “No group file storage”.`,
	members: (s, a) => `In <a href="${s}/members">Members Settings</a>, remove everyone except you and ${a}.`,
};
/**
 * The note the AMYBO account leaves at the top of a refused no-key group: what to change there, with links to the
 * group's own settings pages. The owner gave us no address, so this is the only way to tell them. `account`: the
 * AMYBO account's user name (ZOTERO_AMYBO_ACCOUNT).
 */
export function fixNoteHtml(groupId: number, problems: GateProblem[], account = ''): string {
	const settings = `https://www.zotero.org/groups/${groupId}/settings`;
	const who = account ? esc(account) : 'the AMYBO account';
	return [
		'<h1>AMYBO can’t sync this group yet</h1>',
		`<p>Thanks for sharing this group with AMYBO. It needs ${problems.length === 1 ? 'one change' : 'a few changes'} first:</p>`,
		`<ul>${problems.map((p) => `<li>${NOTE_FIX[p](settings, who)}</li>`).join('')}</ul>`,
		'<p>Once that’s done, this note will disappear by itself within the hour and syncing will start.</p>',
	].join('\n');
}
/** zotero_meta nokey_notes: { "<group id>": the AMYBO account's note in that group, or why it could not be left. */
type NoteState = { why: string; key?: string; version?: number; error?: string };
/** A paper that fails this many checks in a row is given up on (the admin is told) until the person changes it. */
export const MAX_TRIES = 5;
/** A first full look at a person's folders, saved as it goes: the folders listed so far and the papers they hold. */
type Scan = { target: number | null; done: string[]; members: string[] };

/**
 * env.DB, counting its queries (each statement of a batch counts, as Cloudflare counts them): a run stops starting new
 * work once it has made ZOTERO_MAX_D1, well inside the 1,000 a Workers Paid invocation may make.
 */
export function countingDb(db: D1Database, counter: { n: number }): D1Database {
	const real = new WeakMap<object, unknown>();
	const stmt = (st: object): object => {
		const px = new Proxy(st, {
			get(t, k) {
				const v = (t as Record<string | symbol, unknown>)[k];
				if (typeof v !== 'function') return v;
				if (k === 'bind') return (...a: unknown[]) => stmt((v as (...a: unknown[]) => object).apply(t, a));
				if (k === 'run' || k === 'first' || k === 'all' || k === 'raw') return (...a: unknown[]) => (counter.n++, (v as (...a: unknown[]) => unknown).apply(t, a));
				return (v as (...a: unknown[]) => unknown).bind(t);
			},
		});
		real.set(px, st);
		return px;
	};
	return new Proxy(db, {
		get(t, k) {
			const v = (t as unknown as Record<string | symbol, unknown>)[k];
			if (k === 'prepare') return (sql: string) => stmt(t.prepare(sql));
			if (k === 'batch') return (list: object[]) => ((counter.n += list.length), t.batch(list.map((x) => (real.get(x) ?? x) as never)));
			return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
		},
	});
}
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

/** One email per refused group: who and where, and a note the admin can forward as it stands. */
function outsiderEmail(g: { id: number; name: string; owner: number | null; ownerName: string | null }, amyboGroup: string) {
	const who = g.ownerName
		? `Owner: Zotero user name ${g.ownerName}, https://www.zotero.org/${encodeURIComponent(g.ownerName)}`
		: `Owner: their Zotero user name is not known (the group has nothing in it to read it from); their user number is ${g.owner ?? 'unknown'}.`;
	const join = `https://www.zotero.org/groups/${amyboGroup}`;
	return {
		subject: `Zotero sync: not syncing ${g.name} (owner not in the AMYBO group)`,
		lines: [
			`Not synced: "${g.name}" (group ${g.id}), https://www.zotero.org/groups/${g.id}`,
			who,
			'Its owner is not a member of the AMYBO Zotero group, and only members\' papers are synced. Nothing was left in their group. It is picked up within the hour of the owner joining the AMYBO group, with nothing for them to redo.',
			[
				'Ready to forward:',
				'Thank you for sharing your Zotero group with AMYBO. Syncing is for members of the AMYBO Zotero group, so your papers are not being copied yet.',
				`Please join the group here: ${join}`,
				'Once you have joined, your group is picked up automatically within the hour. Nothing needs redoing.',
			].join('\n\n'),
		],
	};
}

/** The admin's email: whether the owner of a refused no-key group was told, by a note in their group. */
const noteLine = (noteError: string | null | undefined) =>
	noteError ? ` A note telling the owner how to fix it could not be left in their group: ${noteError}.` : ' A note telling the owner how to fix it was left in their group.';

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
	// People with a key, and groups shared with the AMYBO account (no key: via 'amybo'), the latter only while the group
	// key is known to be the account named in ZOTERO_AMYBO_ACCOUNT (amybo_uid, set by the hourly look).
	const amybo = (env.ZOTERO_AMYBO_ACCOUNT ?? '').trim();
	const select = async () =>
		(
			await db.prepare(`SELECT * FROM zotero_people WHERE status IN ('active', 'no-collection') AND (key_enc IS NOT NULL${amybo && Number(await getMeta(db, 'amybo_uid')) ? " OR via = 'amybo'" : ''}) ${which} ORDER BY (COALESCE(last_change_at, 0) > ?) DESC, next_due LIMIT 20`)
				.bind(...(o.userIds ? ids : o.all ? [] : [now()]), activeSince)
				.all<PersonRow>()
		).results ?? [];
	let people = await select();
	// At most hourly: which groups the AMYBO account has been added to (the no-key way to share).
	const discover = !o.userIds && !!amybo && env.ZOTERO_DISCOVER !== 'false' && now() - Number((await getMeta(db, 'discovered_at')) ?? 0) >= DISCOVER_MS;
	// Every tick, one request: a group the AMYBO account was added to since the last look is looked at now, not within the hour.
	const peek = !discover && !o.userIds && !!amybo && env.ZOTERO_DISCOVER !== 'false' && !!Number(await getMeta(db, 'amybo_uid'));
	if (!people.length && !discover && !peek) return { ...report, why: o.userIds ? 'nobody named is syncing' : 'nobody due' };
	const lock = await takeLock(db, now());
	if (!lock) return { ...report, why: 'locked: another run is under way' };

	const budget = o.budget ?? (Number(env.ZOTERO_MAX_REQUESTS) || (env.PAID_PLAN === 'true' ? 500 : 35));
	const client = new ZoteroClient({ fetch: o.fetch, budget, now, dryRun: env.ZOTERO_DRY_RUN === 'true' });
	const d1 = { n: 0 };
	const run = new Run({ ...env, DB: countingDb(db, d1) }, client, now, d1, posNum(env.ZOTERO_MAX_D1, 700));
	report.ran = true;
	try {
		if (discover || peek) {
			try {
				if (discover || (await run.hasNewGroup())) report.discovered = await run.discover();
			} catch (e) {
				if (e instanceof OutOfBudget || e instanceof ZoteroPause || e instanceof GroupKeyError) throw e;
				// Tried again in an hour; the keyed sign-ups carry on regardless.
				if (discover) await setMeta(db, 'discovered_at', String(now()));
				await log(db, null, 'discover-failed', String((e as Error)?.message ?? e));
			}
			people = await select();
		}
		if (people.length) await run.refreshIndex();
		for (let i = 0; i < people.length; i++) {
			if (client.spent || run.d1Spent()) break;
			// One person may not take the whole run while others wait: at most 60% of what is left (at least 8 requests).
			const others = people.length - 1 - i;
			client.budget = others ? Math.min(budget, client.used + Math.max(8, Math.ceil((budget - client.used) * 0.6))) : budget;
			try {
				report.people.push(await run.person(people[i]));
			} finally {
				client.budget = budget;
			}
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
		try {
			// Unmatched folders are read from the papers' rows, so a run cut short still reports them (now or next run).
			await run.reportFolders().catch((e) => console.error('zotero: folder report failed', e));
			if (client.backoffUntil > now()) await setMeta(db, 'pause_until', String(client.backoffUntil));
		} finally {
			await dropLock(db, lock);
		}
	}
	report.requests = client.used;
	report.d1 = d1.n;
	if (client.dryRun) report.refused = client.refused;
	report.groupVersion = run.groupVersion;
	return report;
}

export const INCOMING_DEFAULT = 'Incoming closed access';
/** A group source's whole library, standing where AMYBO closed stands (not a Zotero key: those are 8 letters/digits). */
export const LIBRARY_ROOT = '*';
/** zotero_meta folders_reported: { "<path>": { state: "unmatched" | "matched", at } }, so the admin is told once each. */
type Reported = Record<string, { state: 'unmatched' | 'matched'; at: string }>;

class Run {
	groupVersion = 0;
	/** The AMYBO account's user number (the no-key way), from this run's look at its groups, else the last one's. */
	private amyboUid = 0;
	/** groupGate's answer for each no-key group this run: from the hourly look's list, else read before its first sync. */
	private gates = new Map<number, string | null>();
	/** The same, one by one (for the note left in a refused group). */
	private gateProblems = new Map<number, GateProblem[]>();
	/** zotero_meta nokey_notes, read at most once a run. */
	private notesState: Record<string, NoteState> | null = null;
	/** The group's folders, read at most once a run, when needed. */
	private gfolders: Promise<FolderTree> | null = null;
	private incomingKey: Promise<string> | null = null;
	/**
	 * A PUT of one group item went through since the index was last read. Its response's library version may include
	 * other people's changes the index has not seen, so it never moves groupVersion on: the next create reads the
	 * changes first (refreshIndex), as does the next paper's match.
	 */
	private wrote = false;
	private foldersChecked = false;
	private flaggedFolders = false;
	readonly db: D1Database;
	readonly G: string;
	readonly look: ReturnType<typeof indexLookup>;
	readonly env: ZoteroEnv;
	readonly client: ZoteroClient;
	readonly now: () => number;
	readonly d1: { n: number };
	readonly maxD1: number;
	constructor(env: ZoteroEnv, client: ZoteroClient, now: () => number, d1: { n: number } = { n: 0 }, maxD1 = Infinity) {
		this.env = env;
		this.client = client;
		this.now = now;
		this.d1 = d1;
		this.maxD1 = maxD1;
		this.db = env.DB;
		this.G = groupId(env);
		this.look = indexLookup(env.DB);
	}
	d1Spent() {
		return this.d1.n >= this.maxD1;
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
		this.wrote = false;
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
		if (!this.foldersChecked) {
			this.foldersChecked = true;
			await this.checkReportedFolders();
		}
	}

	/** The AMYBO group's folders (collections). */
	groupFolders(): Promise<FolderTree> {
		this.gfolders ??= this.group(() => this.client.getAll<{ key: string; data: { name: string; parentCollection?: string | false } }>(`/groups/${this.G}/collections?format=json`, this.env.ZOTERO_GROUP_KEY!)).then((r) => folderTree(r?.items ?? []));
		return this.gfolders;
	}

	/** The Incoming folder's key: found by name, else made once (the only group folder this code ever makes). */
	incoming(): Promise<string> {
		this.incomingKey ??= (async () => {
			const name = this.env.ZOTERO_INCOMING_COLLECTION || INCOMING_DEFAULT;
			for (let attempt = 0; ; attempt++) {
				const tree = await this.groupFolders();
				const found = findFolderByName(tree, name);
				if (found) return found;
				if (this.wrote) await this.refreshIndex();
				try {
					const r = await this.group(() =>
						this.client.request<{ successful?: Record<string, { key: string }>; success?: Record<string, string>; failed?: Record<string, { code: number; message: string }> }>('POST', `/groups/${this.G}/collections`, this.env.ZOTERO_GROUP_KEY!, {
							body: [{ name, parentCollection: false }],
							headers: { 'If-Unmodified-Since-Version': String(this.groupVersion), 'Zotero-Write-Token': writeToken() },
						}),
					);
					const key = r.data?.successful?.['0']?.key ?? r.data?.success?.['0'];
					if (!key) throw new Error(`Zotero did not make the "${name}" folder: ${JSON.stringify(r.data?.failed ?? {}).slice(0, 200)}`);
					if (r.version) this.groupVersion = r.version;
					await setMeta(this.db, 'group_version', String(this.groupVersion));
					tree.set(key, { key, name, parent: null });
					await log(this.db, null, 'incoming-folder', `made the group folder "${name}" (${key})`);
					return key;
				} catch (e) {
					// The group changed meanwhile (someone may have just made it): read again, once.
					if (e instanceof ZoteroHttpError && e.status === 412 && attempt === 0) {
						this.gfolders = null;
						await this.refreshIndex();
						continue;
					}
					throw e;
				}
			}
		})();
		this.incomingKey.catch(() => (this.incomingKey = null));
		return this.incomingKey;
	}

	/**
	 * Every tick (5 minutes): has the AMYBO account been added to a group the last look did not see? One request (the
	 * account's group list); the full look runs only if so, so a refused group is known within one tick, not the hour.
	 */
	async hasNewGroup(): Promise<boolean> {
		const uid = Number(await getMeta(this.db, 'amybo_uid'));
		if (!uid) return false;
		const seen = new Set(parseJson<number[]>(await getMeta(this.db, 'groups_seen'), []).map(String));
		const list = (await this.group(() => this.client.getAll<{ id: number }>(`/users/${uid}/groups?format=json`, this.env.ZOTERO_GROUP_KEY!)))?.items ?? [];
		return list.some((g) => String(g.id) !== this.G && !seen.has(String(g.id)));
	}

	/** A refused group's owner, by Zotero user name, from what they made in it (none made: unknown). One request. */
	private async ownerName(gid: number, owner: number | null): Promise<string | null> {
		try {
			const r = await this.client.get<ZObj[]>(`/groups/${gid}/items?format=json&limit=25`, this.env.ZOTERO_GROUP_KEY!);
			for (const o of Array.isArray(r.data) ? r.data : []) {
				const by = o.meta?.createdByUser;
				if (by?.username && (owner == null || by.id === owner)) return by.username.trim() || null;
			}
		} catch (e) {
			if (e instanceof OutOfBudget || e instanceof ZoteroPause) throw e;
		}
		return null;
	}

	/**
	 * The no-key way: every group the AMYBO account has been added to, other than the AMYBO group and groups someone
	 * already shares with a key of their own, is a source (all of it, as with a group key). Only if groupGate passes;
	 * otherwise the admin is told once. A group the account is no longer in drops out; its copies stay.
	 */
	async discover(): Promise<Discovery> {
		const gk = this.env.ZOTERO_GROUP_KEY!;
		const out: Discovery = { groups: 0, syncing: [], added: [], refused: [], outsiders: [], left: [] };
		// Asked each time (one request an hour), not kept: the key may be replaced by one of another account. Only the
		// account named in ZOTERO_AMYBO_ACCOUNT may look: any other account's groups are none of the sync's business.
		const k = (await this.group(() => this.client.get<{ userID?: number; username?: string }>('/keys/current', gk))).data;
		const uid = Number(k?.userID) || 0;
		if (!uid) throw new Error('Zotero did not say whose the group key is');
		const want = (this.env.ZOTERO_AMYBO_ACCOUNT ?? '').trim();
		const got = String(k?.username ?? '');
		if (!want || got.toLowerCase() !== want.toLowerCase()) {
			// No-key groups stop being synced until the names agree (amybo_uid cleared); the admin is told once.
			await setMeta(this.db, 'amybo_uid', '');
			if ((await getMeta(this.db, 'amybo_mismatch')) !== got) {
				await setMeta(this.db, 'amybo_mismatch', got);
				await notifyAdmin(this.env, 'Zotero sync: the no-key way is off', [
					`ZOTERO_GROUP_KEY belongs to the Zotero account "${got || '?'}", not "${want}" (ZOTERO_AMYBO_ACCOUNT), so groups shared with the AMYBO account are not looked for or synced.`,
					'Set ZOTERO_AMYBO_ACCOUNT to the AMYBO account\'s user name, or use a key of that account.',
				]);
			}
			throw new Error(`the group key is the account "${got}", not ZOTERO_AMYBO_ACCOUNT "${want}"`);
		}
		await setMeta(this.db, 'amybo_mismatch', '');
		await setMeta(this.db, 'amybo_uid', String(uid));
		this.amyboUid = uid;
		type G = { id: number; data: GroupData };
		const list = (await this.group(() => this.client.getAll<G>(`/users/${uid}/groups?format=json`, gk)))?.items ?? [];
		const members = amyboMembers(list.find((g) => String(g.id) === this.G)?.data ?? {});
		if (!members.size) throw new Error('the AMYBO group is not in the AMYBO account\'s groups, so its members are not known');
		const keyed = new Set(((await this.db.prepare("SELECT source FROM zotero_people WHERE source IS NOT NULL AND COALESCE(via, 'key') <> 'amybo' AND status IN ('active', 'no-collection') AND key_enc IS NOT NULL").all<{ source: string }>()).results ?? []).map((r) => r.source));
		const reported = parseJson<Record<string, string>>(await getMeta(this.db, 'nokey_reported'), {});
		const seen = new Set<number>();
		const now = nowIso();
		for (const g of list) {
			if (String(g.id) === this.G) continue;
			out.groups++;
			const source = `groups/${g.id}`;
			const name = String(g.data.name ?? `group ${g.id}`);
			if (keyed.has(source)) {
				await this.db.prepare("UPDATE zotero_people SET status = 'covered', updated_at = ? WHERE user_id = ? AND via = 'amybo' AND status NOT IN ('covered', 'blocked')").bind(now, -g.id).run();
				await this.removeNote(g.id);
				continue;
			}
			seen.add(g.id);
			const problems = groupProblems(g.data, uid);
			const why = groupGate(g.data, uid);
			this.gates.set(g.id, why);
			this.gateProblems.set(g.id, problems);
			const before = await this.db.prepare('SELECT status FROM zotero_people WHERE user_id = ?').bind(-g.id).first<{ status: string }>();
			// Stopped (by the owner), blocked (by the admin) or covered (by the owner's key): never started again here.
			if (before && STICKY.has(before.status)) {
				await this.removeNote(g.id);
				continue;
			}
			// Members only: the owner must be in the AMYBO group. Nothing is synced and nothing is left in their group.
			if (!members.has(g.data.owner ?? 0)) {
				if (before && before.status !== 'refused') await this.db.prepare("UPDATE zotero_people SET status = 'refused', stop_reason = ?, updated_at = ? WHERE user_id = ?").bind(NOT_MEMBER, now, -g.id).run();
				// Looked up before it is recorded as reported: if that runs out of requests, the whole look is repeated.
				if (reported[g.id] !== NOT_MEMBER) out.outsiders.push({ id: g.id, name, owner: g.data.owner ?? null, ownerName: await this.ownerName(g.id, g.data.owner ?? null) });
				reported[g.id] = NOT_MEMBER;
				continue;
			}
			if (why) {
				if (before && before.status !== 'refused') await this.db.prepare("UPDATE zotero_people SET status = 'refused', stop_reason = ?, updated_at = ? WHERE user_id = ?").bind(why, now, -g.id).run();
				// The owner gave us no address: a note in their group tells them what to change (left once, kept up to date).
				const noteError = await this.leaveNote(g.id, problems);
				if (reported[g.id] !== why) out.refused.push({ id: g.id, name, why, noteError });
				reported[g.id] = why;
				continue;
			}
			delete reported[g.id];
			// Fixed: the note goes before anything is synced.
			await this.removeNote(g.id);
			out.syncing.push(g.id);
			if (before?.status === 'active') continue;
			// The person is the group's owner; the row is the group's own (user_id -<group id>), so it never clashes with a
			// sign-up of theirs with a key.
			await this.db
				.prepare(`INSERT INTO zotero_people (user_id, username, display_name, key_enc, key_hash, collection_key, status, lib_version, next_due, source, via, owner_id, created_at, updated_at)
					VALUES (?, ?, ?, NULL, NULL, NULL, 'active', 0, 0, ?, 'amybo', ?, ?, ?)
					ON CONFLICT (user_id) DO UPDATE SET display_name = excluded.display_name, status = 'active', stop_reason = NULL, source = excluded.source, via = 'amybo', owner_id = excluded.owner_id, next_due = 0, updated_at = excluded.updated_at`)
				.bind(-g.id, `group ${g.id}`, name, source, g.data.owner ?? null, now, now)
				.run();
			await log(this.db, -g.id, 'group-added', `${name} (group ${g.id}, owner ${g.data.owner ?? '?'})`);
			out.added.push(g.id);
		}
		// No longer in the list: the account was taken out, or the group deleted. It drops out; copies stay.
		// A stopped group goes to 'left' too, so that adding the account back starts it again.
		for (const r of (await this.db.prepare("SELECT user_id FROM zotero_people WHERE via = 'amybo' AND status IN ('active', 'no-collection', 'refused', 'stopped')").all<{ user_id: number }>()).results ?? []) {
			if (seen.has(-r.user_id)) continue;
			await updatePerson(this.db, r.user_id, { status: 'left', stop_reason: 'the AMYBO account is no longer in the group (or it was deleted)', pending: null, scan: null });
			await log(this.db, r.user_id, 'left', 'not in the AMYBO account\'s groups any more');
			out.left.push(-r.user_id);
		}
		for (const id of Object.keys(reported)) if (!list.some((g) => String(g.id) === id)) delete reported[id];
		// A group the account has left: its note cannot be reached any more (nor synced from).
		const notes = await this.notes();
		if (Object.keys(notes).some((id) => !list.some((g) => String(g.id) === id))) {
			for (const id of Object.keys(notes)) if (!list.some((g) => String(g.id) === id)) delete notes[id];
			await this.saveNotes();
		}
		await setMeta(this.db, 'nokey_reported', JSON.stringify(reported));
		await setMeta(this.db, 'discovered_at', String(this.now()));
		await setMeta(this.db, 'groups_seen', JSON.stringify(list.map((g) => g.id).filter((id) => String(id) !== this.G)));
		for (const g of out.outsiders) {
			const mail = outsiderEmail(g, this.G);
			await notifyAdmin(this.env, mail.subject, mail.lines);
		}
		if (out.added.length || out.refused.length) {
			const named = (id: number) => `"${String(list.find((g) => g.id === id)?.data.name ?? id)}" (group ${id}, owner ${list.find((g) => g.id === id)?.data.owner ?? '?'})`;
			await notifyAdmin(this.env, `Zotero sync: groups shared with the AMYBO account`, [
				...out.added.map((id) => `Now syncing ${named(id)}: everything in it is copied to the AMYBO group, details only.`),
				...out.refused.map((g) => `Not synced: ${named(g.id)} ${g.why}. Ask the owner to change it in the group's Library Settings on zotero.org; it is picked up within the hour after.${noteLine(g.noteError)}`),
			]);
		}
		return out;
	}

	private async notes(): Promise<Record<string, NoteState>> {
		return (this.notesState ??= parseJson<Record<string, NoteState>>(await getMeta(this.db, 'nokey_notes'), {}));
	}
	private saveNotes() {
		return setMeta(this.db, 'nokey_notes', Object.keys(this.notesState ?? {}).length ? JSON.stringify(this.notesState) : null);
	}

	/**
	 * Leave (or bring up to date) the note telling a refused group's owner what to change: one standalone note at the top
	 * of their group, written by the AMYBO account. Not written again while the reasons stay the same, but looked for at
	 * each check: one the owner deleted or binned is left again. Null if the note is there; else why it could not be left
	 * (the admin's email says so). Never throws, but for Zotero asking us to wait.
	 */
	async leaveNote(gid: number, problems: GateProblem[]): Promise<string | null> {
		if (!problems.length) return "the group's settings could not be checked";
		const notes = await this.notes();
		const cur = notes[gid];
		const why = problems.join(',');
		const same = !!cur?.key && cur.why === why && !cur.error;
		const gk = this.env.ZOTERO_GROUP_KEY!;
		const note = fixNoteHtml(gid, problems, (this.env.ZOTERO_AMYBO_ACCOUNT ?? '').trim());
		type W = { successful?: Record<string, { key: string; version?: number }>; unchanged?: Record<string, string>; failed?: Record<string, { code: number; message: string }> };
		const post = async (key?: string, version?: number): Promise<{ key: string; version: number } | { code: number; message: string }> => {
			const r = await this.client.request<W>('POST', `/groups/${gid}/items`, gk, {
				body: [{ itemType: 'note', note, tags: [], collections: [], relations: {}, ...(key ? { key, version } : {}) }],
				headers: key ? {} : { 'Zotero-Write-Token': writeToken() },
			});
			const ok = r.data?.successful?.['0'];
			if (ok?.key) return { key: ok.key, version: Number(ok.version ?? r.version ?? 0) };
			if (key && r.data?.unchanged?.['0']) return { key, version: version ?? 0 };
			const f = r.data?.failed?.['0'];
			return { code: f?.code ?? 0, message: f?.message ?? 'no answer' };
		};
		try {
			let res: Awaited<ReturnType<typeof post>>;
			if (same) {
				const there = await this.client.request<{ data?: { deleted?: boolean | number } }>('GET', `/groups/${gid}/items/${cur!.key}`, gk, { okStatuses: [404] });
				if (there.status !== 404 && !there.data?.data?.deleted) return null;
				res = await post();
			} else res = await post(cur?.key, cur?.version);
			if (!same && 'code' in res && cur?.key) {
				// Changed or deleted in the group since (by its owner): read it again and update it, or leave a new one.
				const now = await this.client.request<{ version?: number }>('GET', `/groups/${gid}/items/${cur.key}`, gk, { okStatuses: [404] });
				res = now.status === 404 ? await post() : await post(cur.key, Number(now.data?.version ?? now.version ?? 0));
			}
			if ('code' in res) throw res.code === 403 ? new ZoteroHttpError(403, `/groups/${gid}/items`, res.message) : new Error(`Zotero refused it: ${res.code} ${res.message}`);
			notes[gid] = { why, key: res.key, version: res.version };
			await this.saveNotes();
			await log(this.db, -gid, 'note-left', `${res.key}: ${why}`);
			return null;
		} catch (e) {
			if (e instanceof ZoteroPause || e instanceof OutOfBudget) throw e;
			const error =
				e instanceof ZoteroHttpError && e.status === 403
					? "Zotero refused the AMYBO account write access to it (its key needs Default Group Permissions Read/Write, and the group's Library Editing must allow members)"
					: String((e as Error)?.message ?? e);
			// An older note stays known (never synced, and deleted once the group is fixed); tried again at the next look.
			notes[gid] = { ...(cur ?? { why: '' }), error: error.slice(0, 300) };
			await this.saveNotes();
			await log(this.db, -gid, 'note-failed', error);
			return error;
		}
	}

	/** The group is fine now (or no longer ours to check): its note goes. Never throws, but for Zotero asking us to wait. */
	async removeNote(gid: number) {
		const notes = await this.notes();
		const cur = notes[gid];
		if (!cur) return;
		const gk = this.env.ZOTERO_GROUP_KEY!;
		try {
			if (cur.key) {
				let version = cur.version ?? 0;
				for (let attempt = 0; ; attempt++) {
					const r = await this.client.request('DELETE', `/groups/${gid}/items/${cur.key}`, gk, { headers: { 'If-Unmodified-Since-Version': String(version) }, okStatuses: [404, 412] });
					if (r.status !== 412) break;
					// Edited in the group since: deleted all the same (it is ours), at its new version, once.
					if (attempt) throw new Error('Zotero refused the delete twice (412)');
					const now = await this.client.request<{ version?: number }>('GET', `/groups/${gid}/items/${cur.key}`, gk, { okStatuses: [404] });
					if (now.status === 404) break;
					version = Number(now.data?.version ?? now.version ?? 0);
				}
				await log(this.db, -gid, 'note-removed', cur.key);
			}
			delete notes[gid];
			await this.saveNotes();
		} catch (e) {
			if (e instanceof ZoteroPause || e instanceof OutOfBudget) throw e;
			// Kept: still never synced (its key is known), and tried again next time.
			await log(this.db, -gid, 'note-remove-failed', String((e as Error)?.message ?? e));
		}
	}

	/**
	 * Tell the admin, once each, about folder paths with no match in the group, with how many papers came from each. Read
	 * from the papers' rows, so paths from a run that was cut short are reported by the next one.
	 */
	async reportFolders() {
		// Only when a paper was filed with an unmatched path since the last report (flag set as it is filed): one small
		// read otherwise.
		if (!(await getMeta(this.db, 'folders_pending'))) return;
		await setMeta(this.db, 'folders_pending', null);
		const rows = (await this.db.prepare("SELECT i.unmatched, COALESCE(p.display_name, p.username, CAST(p.user_id AS TEXT)) AS name FROM zotero_items i JOIN zotero_people p ON p.user_id = i.user_id WHERE i.unmatched IS NOT NULL AND i.state = 'synced'").all<{ unmatched: string; name: string }>()).results ?? [];
		if (!rows.length) return;
		const paths = new Map<string, { names: Set<string>; n: number }>();
		for (const r of rows) for (const u of parseJson<string[]>(r.unmatched, [])) {
			const e = paths.get(u) ?? { names: new Set<string>(), n: 0 };
			e.names.add(r.name);
			e.n++;
			paths.set(u, e);
		}
		const reported = parseJson<Reported>(await getMeta(this.db, 'folders_reported'), {});
		const fresh = [...paths.keys()].filter((k) => !reported[k]).sort();
		if (!fresh.length) return;
		const incoming = this.env.ZOTERO_INCOMING_COLLECTION || INCOMING_DEFAULT;
		const lines: string[] = [];
		for (const path of fresh) {
			const { names, n } = paths.get(path)!;
			lines.push(`"${path}" (${[...names].join(', ')}): ${n} paper${n === 1 ? '' : 's'} so far.`);
			reported[path] = { state: 'unmatched', at: nowIso() };
			await log(this.db, null, 'folder-unmatched', `${path}: ${n}`);
		}
		await setMeta(this.db, 'folders_reported', JSON.stringify(reported));
		await notifyAdmin(this.env, `Zotero sync: ${fresh.length} folder${fresh.length === 1 ? '' : 's'} with no match in the AMYBO group`, [
			'Papers were synced from these folders under AMYBO closed, but the AMYBO group has no folder that matches:',
			...lines,
			`Their copies are in the group folder "${incoming}" (or, where part of the path matched, in that folder), for someone to sort. To have later papers go to the right place, make or rename a group folder with the same name (case, punctuation, "&" and a plural "s" do not matter). Papers already in "${incoming}" are not moved: move them by hand. No group folder is ever made automatically except "${incoming}".`,
		]);
	}

	private async unmatchedCount(path: string): Promise<number> {
		return (await this.db.prepare("SELECT COUNT(*) AS n FROM zotero_items WHERE unmatched IS NOT NULL AND instr(unmatched, ?) > 0 AND state = 'synced'").bind(JSON.stringify(path)).first<{ n: number }>())?.n ?? 0;
	}

	/** When the group has changed: a reported folder path that now has a full match is reported once more. */
	private async checkReportedFolders() {
		const reported = parseJson<Reported>(await getMeta(this.db, 'folders_reported'), {});
		const open = Object.keys(reported).filter((k) => reported[k].state === 'unmatched');
		if (!open.length) return;
		this.gfolders = null;
		const tree = await this.groupFolders();
		const now = open.filter((path) => {
			const parts = readPath(path);
			return matchFolder(tree, parts)?.depth === parts.length;
		});
		if (!now.length) return;
		const incoming = this.env.ZOTERO_INCOMING_COLLECTION || INCOMING_DEFAULT;
		const lines: string[] = [];
		for (const path of now) {
			const n = await this.unmatchedCount(path);
			lines.push(`"${path}" now matches a group folder. ${n} paper${n === 1 ? '' : 's'} from it ${n === 1 ? 'is' : 'are'} still in "${incoming}" (or the folder above): move ${n === 1 ? 'it' : 'them'} by hand.`);
			reported[path] = { state: 'matched', at: nowIso() };
			await log(this.db, null, 'folder-matched', `${path}: ${n} left in ${incoming}`);
		}
		await setMeta(this.db, 'folders_reported', JSON.stringify(reported));
		await notifyAdmin(this.env, `Zotero sync: ${now.length} folder${now.length === 1 ? '' : 's'} now ${now.length === 1 ? 'has a match' : 'have matches'} in the AMYBO group`, [
			...lines,
			'Papers synced from now on go to the matching folder. Papers already synced are not moved.',
		]);
	}

	/**
	 * The person's folders (all the source library's collections). For a group source the library itself is the root
	 * (LIBRARY_ROOT), with the group's top-level folders under it, so it plays the part of AMYBO closed.
	 */
	private async userFolders(source: string, key: string): Promise<FolderTree> {
		const r = await this.client.getAll<{ key: string; data: { name: string; parentCollection?: string | false } }>(`/${source}/collections?format=json`, key);
		const tree = folderTree(r?.items ?? []);
		if (isGroupSource(source)) {
			for (const f of tree.values()) if (!f.parent) f.parent = LIBRARY_ROOT;
			tree.set(LIBRARY_ROOT, { key: LIBRARY_ROOT, name: '', parent: null });
		}
		return tree;
	}

	async person(p: PersonRow): Promise<PersonReport> {
		const rep: PersonReport = { userId: p.user_id, name: p.display_name || p.username || String(p.user_id), status: p.status, created: [], updated: [], unchanged: [], skipped: [], removed: [], notesCreated: 0, notesUpdated: 0, highlightNotes: 0, unmatched: [], left: 0, errors: [] };
		const sched = schedule(this.env);
		// When to check again: from the last change known (moved on below when Zotero reports one).
		// Activity: the last change (or wake); before any, signing up counts, so nobody is dormant from the start.
		let lastChange = p.last_change_at ?? (Date.parse(p.created_at) || null);
		const nextDue = () => this.now() + intervalMs(sched, lastChange, this.now());
		let key: string;
		// A group shared with the AMYBO account (no key of theirs): read with the AMYBO account's own key.
		const viaAmybo = p.via === 'amybo';
		try {
			key = viaAmybo ? this.env.ZOTERO_GROUP_KEY! : await decryptKey(this.env.ZOTERO_KEY_SECRET, p.key_enc!);
		} catch (e) {
			rep.errors.push('the stored key cannot be decrypted (was ZOTERO_KEY_SECRET changed?)');
			await updatePerson(this.db, p.user_id, { last_error: rep.errors[0], next_due: nextDue() });
			return rep;
		}
		const user = async <T>(fn: () => Promise<T>): Promise<T> => {
			try {
				return await fn();
			} catch (e) {
				if (viaAmybo && e instanceof ZoteroHttpError && (e.status === 403 || e.status === 401 || e.status === 404)) throw new LeftError(e.message);
				if (e instanceof ZoteroHttpError && (e.status === 403 || e.status === 401)) throw new RevokedError(e.message);
				throw e;
			}
		};
		const gate = async (gid: number): Promise<string | null> => {
			if (!this.gates.has(gid)) {
				this.amyboUid ||= Number(await getMeta(this.db, 'amybo_uid')) || 0;
				const g = (await user(() => this.client.get<{ data?: GroupData }>(`/groups/${gid}`, key))).data?.data ?? {};
				this.gates.set(gid, this.amyboUid ? groupGate(g, this.amyboUid) : 'cannot be checked (the AMYBO account is not known)');
				this.gateProblems.set(gid, this.amyboUid ? groupProblems(g, this.amyboUid) : []);
			}
			return this.gates.get(gid) ?? null;
		};
		let pending = parseJson<string[]>(p.pending, []);
		let target = p.target_version;
		// Where the papers come from: AMYBO closed in their personal library, or the whole of a private group of theirs.
		const source = p.source || `users/${p.user_id}`;
		const inGroup = isGroupSource(source);
		try {
			// A no-key group is checked again before each sync (once a run): its owner may have opened it up since the hourly
			// look. Refused like the look refuses it, and the admin told once.
			if (viaAmybo) {
				const gid = -p.user_id;
				const why = await gate(gid);
				if (why) {
					rep.status = 'refused';
					await updatePerson(this.db, p.user_id, { status: 'refused', stop_reason: why, pending: null, scan: null });
					await log(this.db, p.user_id, 'refused', why);
					const noteError = await this.leaveNote(gid, this.gateProblems.get(gid) ?? []);
					const reported = parseJson<Record<string, string>>(await getMeta(this.db, 'nokey_reported'), {});
					if (reported[gid] !== why) {
						reported[gid] = why;
						await setMeta(this.db, 'nokey_reported', JSON.stringify(reported));
						await notifyAdmin(this.env, 'Zotero sync: groups shared with the AMYBO account', [
							`No longer synced: "${rep.name}" (group ${gid}, owner ${p.owner_id ?? '?'}) ${why}. Ask the owner to change it in the group's Library Settings on zotero.org; it is picked up within the hour after.${noteLine(noteError)}`,
						]);
					}
					return rep;
				}
				await this.removeNote(gid);
			}
			// Never synced: anything the AMYBO account made in a group source (its fix-it note above all), known by who made
			// it (meta.createdByUser) or, when only keys are listed, by the note's key.
			if (inGroup) this.amyboUid ||= Number(await getMeta(this.db, 'amybo_uid')) || 0;
			const noteKey = inGroup ? (await this.notes())[source.slice('groups/'.length)]?.key : undefined;
			const ours = (o: ZObj) => o.key === noteKey || (this.amyboUid > 0 && o.meta?.createdByUser?.id === this.amyboUid);
			// A group source is its owner's papers: anything another member of the group made is theirs to share, not the owner's.
			const ownerId = inGroup ? (viaAmybo ? p.owner_id : p.user_id) ?? 0 : 0;
			const byOther = (o: ZObj) => ownerId > 0 && o.meta?.createdByUser?.id != null && o.meta.createdByUser.id !== ownerId;
			const skip = (o: ZObj) => ours(o) || byOther(o);
			// The collection: found again if it was renamed, deleted or made after signing up. A group source is all of it.
			let ck = inGroup ? LIBRARY_ROOT : p.collection_key;
			if (!inGroup && (!ck || p.status === 'no-collection')) {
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
			const U = `/${source}`;
			// The person's mapped papers are read from D1 only once Zotero has reported a change (or work is pending): a
			// check that Zotero answers 304 reads no item rows at all.
			let rows = new Map<string, ItemRow>();
			// The person's folders: AMYBO closed and every folder under it, at any depth. Read only when needed.
			let tree: FolderTree | null = null;
			const folders = async () => (tree ??= await user(() => this.userFolders(source, key)));
			const ctx = { ck: ck!, folders, source, byOther };

			const failures = parseJson<Record<string, number>>(p.failures, {});
			const saveFailures = () => updatePerson(this.db, p.user_id, { failures: Object.keys(failures).length ? JSON.stringify(failures) : null });
			const gaveUp: string[] = [];

			if (!pending.length) {
				const since = p.lib_version || 0;
				const knownSub = parseJson<string[] | null>(p.subtree, null);
				let scan = parseJson<Scan | null>(p.scan, null);
				let changes: ZObj[] = [];
				let deletedKeys: string[] = [];
				let version: number | null = null;
				let retryOnly = false;
				if (!scan && since && knownSub) {
					// One request for the whole library: anything changed since last time (papers, their notes and highlights, moves
					// between folders, which change a paper's version). Zotero answers 304 when nothing has.
					const r = await user(() => this.client.getAll<ZObj>(`${U}/items?since=${since}&format=json&includeTrashed=1`, key, { ifModifiedSince: since }));
					if (r) {
						changes = r.items;
						version = r.version;
						deletedKeys = (await user(() => this.client.get<{ items?: string[] }>(`${U}/deleted?since=${since}`, key))).data?.items ?? [];
					} else if (Object.keys(failures).length) retryOnly = true;
					else {
						await updatePerson(this.db, p.user_id, { next_due: nextDue(), last_ok_at: nowIso(), last_error: null });
						return rep;
					}
				}
				rows = await itemRows(this.db, p.user_id);
				if (retryOnly) {
					// Nothing new: only the papers that failed before are tried again.
					pending = Object.keys(failures);
					target = since;
				} else {
					const tree = await folders();
					if (!tree.has(ck!)) {
						await updatePerson(this.db, p.user_id, { status: 'no-collection', collection_key: null, next_due: this.now() + 5 * 60_000 });
						rep.status = 'no-collection';
						return rep;
					}
					const sub = subtree(tree, ck!);
					const members = new Set<string>();
					if (scan || !since || !knownSub) {
						// A full look (the first sync, or the first since folders were read): which papers each folder holds, one
						// request a folder, saved as it goes so a run that runs out of requests carries on where it stopped.
						scan ??= { target: null, done: [], members: [] };
						// A group source: every top-level item in it, one request.
						for (const c of (inGroup ? [LIBRARY_ROOT] : [...sub]).filter((c) => !scan!.done.includes(c))) {
							const r = await user(() => this.client.get<string>(c === LIBRARY_ROOT ? `${U}/items/top?format=keys` : `${U}/collections/${c}/items/top?format=keys`, key));
							scan.target ??= r.version;
							scan.members = [...new Set([...scan.members, ...String(r.data).split(/\s+/).filter(Boolean)])];
							scan.done.push(c);
							await updatePerson(this.db, p.user_id, { scan: JSON.stringify(scan) });
						}
						for (const k of scan.members) if (k !== noteKey) members.add(k);
						if (since) {
							const r = await user(() => this.client.getAll<ZObj>(`${U}/items?since=${since}&format=json&includeTrashed=1`, key));
							changes = r?.items ?? [];
							deletedKeys = (await user(() => this.client.get<{ items?: string[] }>(`${U}/deleted?since=${since}`, key))).data?.items ?? [];
						}
						version = scan.target;
					} else {
						// What it held last time (each paper's folders are saved), then what changed since.
						for (const r of rows.values()) {
							if (r.state === 'removed') continue;
							if (inGroup || (parseJson<string[] | null>(r.folders, null)?.some((k) => sub.has(k)) ?? sub.has(ck!))) members.add(r.source_key);
						}
						// Papers that failed were in it then (they may have no row yet).
						for (const k of Object.keys(failures)) members.add(k);
						// A folder new under AMYBO closed (made, or moved in): its papers may not have changed, so list them.
						for (const c of inGroup ? [] : [...sub].filter((c) => !knownSub.includes(c))) {
							const r = await user(() => this.client.get<string>(`${U}/collections/${c}/items/top?format=keys`, key));
							for (const k of String(r.data).split(/\s+/).filter(Boolean)) members.add(k);
						}
						for (const o of changes) {
							if (typeof o.data.parentItem === 'string') continue;
							if (!o.data.deleted && !skip(o) && (inGroup || (o.data.collections ?? []).some((c) => sub.has(c)))) members.add(o.key);
							else members.delete(o.key);
						}
						for (const k of deletedKeys) members.delete(k);
					}
					const affected = new Set<string>();
					for (const k of members) {
						const r = rows.get(k);
						if (!r || r.state === 'removed') affected.add(k);
					}
					// Highlights sit on an attachment, a level below the paper; deleted children change the paper's notes.
					const childOwner = new Map<string, string>();
					for (const r of rows.values()) for (const c of parseJson<string[]>(r.children, [])) childOwner.set(c, r.source_key);
					for (const o of changes) {
						if (skip(o)) continue;
						const parent = typeof o.data.parentItem === 'string' ? o.data.parentItem : o.key;
						const owner = members.has(parent) ? parent : childOwner.get(parent);
						if (owner && members.has(owner)) affected.add(owner);
					}
					for (const k of deletedKeys) {
						const owner = childOwner.get(k);
						if (owner && members.has(owner)) affected.add(owner);
					}
					for (const k of Object.keys(failures)) {
						if (members.has(k)) affected.add(k);
						else delete failures[k];
					}
					// Taken out of the collection (or deleted): the group copy stays, no longer updated.
					for (const r of rows.values()) {
						if ((r.state === 'synced' || r.state === 'skipped' || r.state === 'failed') && !members.has(r.source_key)) {
							await putItem(this.db, { ...r, state: 'removed', removed_at: nowIso() });
							await log(this.db, p.user_id, 'removed', `${r.source_key} ${r.title ?? ''} (group copy ${r.group_key ?? 'none'} kept, no longer updated)`);
							rep.removed.push({ key: r.source_key, title: r.title ?? '', groupKey: r.group_key });
						}
					}
					// Activity (5-minute checks for the next hour) only for a change to what is shared, not elsewhere in the library.
					if ([...affected].some((k) => !(k in failures)) || rep.removed.length) {
						lastChange = this.now();
						await updatePerson(this.db, p.user_id, { last_change_at: lastChange });
					}
					pending = [...affected];
					target = version ?? since;
					await updatePerson(this.db, p.user_id, { pending: JSON.stringify(pending), target_version: target, subtree: JSON.stringify([...sub]), scan: null });
					await saveFailures();
				}
			} else {
				// Carrying on from a run cut short: the papers that failed are tried again too.
				rows = await itemRows(this.db, p.user_id);
				pending = [...new Set([...pending, ...Object.keys(failures)])];
			}

			// The papers to sync, 25 at a time. One that fails is tried again at the next checks, at most MAX_TRIES times;
			// the others carry on, and so does looking for new changes.
			while (pending.length && !this.client.spent && !this.d1Spent()) {
				const batch = pending.slice(0, 25);
				const got = await user(() => this.client.get<ZObj[]>(`${U}/items?itemKey=${batch.join(',')}&format=json`, key));
				const byKey = new Map((Array.isArray(got.data) ? got.data : []).map((o) => [o.key, o]));
				for (const k of batch) {
					const src = byKey.get(k);
					try {
						if (src && !src.data.deleted && !src.data.parentItem && !skip(src)) await this.item(p, key, src, rows.get(k), rep, user, ctx);
						if (k in failures) {
							delete failures[k];
							await saveFailures();
						}
					} catch (e) {
						if (e instanceof RevokedError || e instanceof LeftError || e instanceof OutOfBudget || e instanceof ZoteroPause || e instanceof GroupKeyError) throw e;
						const msg = `${k}: ${String((e as Error)?.message ?? e)}`;
						rep.errors.push(msg);
						await log(this.db, p.user_id, 'error', msg);
						// A write the dry run refused is not the paper's fault: tried again each run, never given up on.
						failures[k] = e instanceof DryRunRefused ? 0 : (failures[k] ?? 0) + 1;
						if (failures[k] >= MAX_TRIES) {
							delete failures[k];
							const title = src ? titleOf(src.data) : k;
							const row = rows.get(k);
							await putItem(this.db, { ...(row ?? { user_id: p.user_id, source_key: k, group_key: null, title, notes: null, annot_note: null, children: null, pushed_tags: null, payload_hash: null, synced_at: null, removed_at: null }), state: 'failed', reason: msg.slice(0, 500) });
							gaveUp.push(`${title} (${k}): ${msg.slice(k.length + 2, 300)}`);
						}
						await saveFailures();
					}
					pending = pending.filter((x) => x !== k);
					await updatePerson(this.db, p.user_id, { pending: JSON.stringify(pending) });
					if (this.client.spent || this.d1Spent()) break;
				}
			}
			rep.left = pending.length;
			if (pending.length) {
				await updatePerson(this.db, p.user_id, { pending: JSON.stringify(pending), next_due: this.now() });
			} else {
				await updatePerson(this.db, p.user_id, { pending: null, lib_version: target ?? p.lib_version, target_version: null, next_due: nextDue(), last_ok_at: nowIso(), last_error: rep.errors[0]?.slice(0, 500) ?? null });
			}
			await this.gaveUp(rep, gaveUp);
		} catch (e) {
			rep.left = pending.length;
			if (e instanceof LeftError) {
				// Like Stop: what is already in the AMYBO group stays.
				rep.status = 'left';
				await updatePerson(this.db, p.user_id, { status: 'left', stop_reason: `the AMYBO account can no longer read the group: ${e.message}`.slice(0, 500), pending: null, scan: null });
				await log(this.db, p.user_id, 'left', e.message);
				return rep;
			}
			if (e instanceof RevokedError) {
				rep.status = 'revoked';
				await updatePerson(this.db, p.user_id, { status: 'revoked', stop_reason: `Zotero refused the key: ${e.message}`, key_enc: null, key_hash: null, wake_hash: null, pending: null, scan: null });
				await log(this.db, p.user_id, 'revoked', e.message);
				// As with Stop: the same group shared the no-key way stops too (see postStop).
				if (inGroup && !viaAmybo) await this.db.prepare("UPDATE zotero_people SET status = 'stopped', stop_reason = ?, pending = NULL, scan = NULL, updated_at = ? WHERE via = 'amybo' AND source = ?").bind("the owner's key was revoked", nowIso(), source).run();
				await notifyAdmin(this.env, `Zotero sync stopped for ${rep.name}`, [
					`Zotero refused ${rep.name}'s key (user ${p.user_id}): ${e.message}.`,
					'Most likely they deleted it at zotero.org/settings/keys, which stops the sync. Their key has been dropped; what is already in the AMYBO group stays. Nothing to do unless they meant to keep syncing: then they paste a new key at https://amybo.org/zotero/sync/.',
				]);
				return rep;
			}
			// Papers that failed are already saved (failures); what is left to do carries on at the next run.
			if (e instanceof OutOfBudget || e instanceof ZoteroPause || e instanceof GroupKeyError) {
				await updatePerson(this.db, p.user_id, { pending: pending.length ? JSON.stringify(pending) : p.pending, next_due: this.now() });
				if (e instanceof OutOfBudget) {
					rep.outOfBudget = true;
					return rep;
				}
				throw e;
			}
			rep.errors.push(String((e as Error)?.message ?? e));
			await updatePerson(this.db, p.user_id, { last_error: rep.errors[0].slice(0, 500), next_due: nextDue(), pending: pending.length ? JSON.stringify(pending) : null });
			await log(this.db, p.user_id, 'error', rep.errors[0]);
		}
		return rep;
	}

	/** Papers given up on after MAX_TRIES failures: the admin is told once (they are tried again if the person changes them). */
	private async gaveUp(rep: PersonReport, list: string[]) {
		if (!list.length) return;
		rep.failed = list;
		await log(this.db, rep.userId, 'failed', list.join('\n'));
		await notifyAdmin(this.env, `Zotero sync: ${list.length} paper${list.length === 1 ? '' : 's'} from ${rep.name} could not be shared`, [
			`These papers in ${rep.name}'s AMYBO closed failed ${MAX_TRIES} times in a row and are no longer tried (they are tried again if ${rep.name} changes them in Zotero):`,
			...list,
		]);
	}
	/** One paper: find or make its group copy, then its notes and its highlights note. */
	private async item(p: PersonRow, key: string, src: ZObj, row: ItemRow | undefined, rep: PersonReport, user: <T>(fn: () => Promise<T>) => Promise<T>, ctx: { ck: string; folders: () => Promise<FolderTree>; source: string; byOther: (o: ZObj) => boolean }) {
		const U = `/${ctx.source}`;
		// Its folders under AMYBO closed (several if it sits in several; AMYBO closed itself is the empty path).
		const tree = await ctx.folders();
		const sub = subtree(tree, ctx.ck);
		const folderKeys = [...new Set((src.data.collections ?? []).filter((c) => sub.has(c)))].sort();
		const paths = (folderKeys.length ? folderKeys : [ctx.ck]).map((c) => pathUnder(tree, ctx.ck, c) ?? []);
		// Filed when the copy is made, and again only when the person has moved the paper (its folders changed): then the
		// newly matching group folder is added. Nothing is ever taken out of a group folder.
		const moved = (row?.folders ?? null) !== JSON.stringify(folderKeys);
		let unmatched = row?.unmatched ?? null;
		const file = async (allowIncoming: boolean) => {
			const f = await fileInto({ paths, group: await this.groupFolders(), rootCollection: this.env.ZOTERO_GROUP_COLLECTION || null, incomingKey: allowIncoming ? () => this.incoming() : null });
			unmatched = f.unmatched.length ? JSON.stringify(f.unmatched) : null;
			if (unmatched && !this.flaggedFolders) {
				this.flaggedFolders = true;
				await setMeta(this.db, 'folders_pending', '1');
			}
			for (const u of f.unmatched) if (!rep.unmatched.includes(u)) rep.unmatched.push(u);
			return f.targets;
		};
		const title = titleOf(src.data);
		const base: ItemRow = { ...(row ?? { user_id: p.user_id, source_key: src.key, group_key: null, state: 'synced', reason: null, title, notes: null, annot_note: null, children: null, pushed_tags: null, payload_hash: null, synced_at: null, removed_at: null }), folders: JSON.stringify(folderKeys) };
		if (src.data.itemType === 'attachment' || src.data.itemType === 'annotation') {
			await putItem(this.db, { ...base, state: 'skipped', reason: 'a file on its own: nothing but the file to share', title });
			rep.skipped.push({ key: src.key, title, reason: 'file only' });
			return;
		}
		// Children: notes are copied; attachments are only looked into for highlights and comments, never sent.
		const children = src.meta?.numChildren === 0 ? [] : (await user(() => this.client.getAll<ZObj>(`${U}/items/${src.key}/children?format=json`, key)))?.items ?? [];
		const notes = children.filter((c) => c.data.itemType === 'note' && !c.data.deleted && !ctx.byOther(c));
		const annotations: Annotation[] = [];
		for (const a of children.filter((c) => c.data.itemType === 'attachment' && (c.meta?.numChildren ?? 0) > 0)) {
			const an = await user(() => this.client.getAll<ZObj>(`${U}/items/${a.key}/children?format=json`, key));
			for (const x of an?.items ?? []) if (x.data.itemType === 'annotation' && !ctx.byOther(x)) annotations.push(x as Annotation);
		}
		const childKeys = children.map((c) => c.key);

		const pushed = row?.pushed_tags ? parseJson<string[]>(row.pushed_tags, []) : null;
		const srcTags = (src.data.tags ?? []).map((t) => t.tag.trim()).filter(Boolean);
		let groupKey = '';
		for (let attempt = 0; ; attempt++) {
			if (this.wrote) await this.refreshIndex();
			const match: Match = await findGroupCopy(src, ctx.source, this.G, this.look, row?.group_key);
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
					const payload = mapItem(src, { userId: p.user_id, source: ctx.source });
					payload.collections = await file(true);
					groupKey = (await this.create([payload]))[0];
					rep.created.push({ key: src.key, title, groupKey });
					await log(this.db, p.user_id, 'created', `${src.key} -> ${groupKey} ${title}`);
				} else {
					const entry = match.entry;
					groupKey = entry.key;
					const payload = mapItem(src, { userId: p.user_id, existing: entry.data, pushedTags: pushed });
					if (moved) {
						// Only ever added to. A copy someone has already filed (it is in a folder) does not go into Incoming too.
						const have = entry.data.collections ?? [];
						payload.collections = [...new Set([...have, ...(await file(have.length === 0))])];
					}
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
		await putItem(this.db, { ...base, group_key: groupKey, state: 'synced', reason: null, title, children: JSON.stringify(childKeys), pushed_tags: JSON.stringify(srcTags), synced_at: nowIso(), removed_at: null, notes: JSON.stringify(noteMap), folders: JSON.stringify(folderKeys), unmatched });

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
			if (!existing) existing = (await this.look.bySameAs(sourceItemUri(ctx.source, n.key))).find((e) => !e.trashed);
			if (existing) {
				noteMap[n.key] = existing.key;
				const payload = mapNote(n, existing.parent ?? groupKey, { userId: p.user_id, source: ctx.source, existing: existing.data });
				if (differs(payload, existing.data)) {
					await this.put(existing, payload);
					rep.notesUpdated++;
				}
			} else creates.push({ src: n.key, payload: mapNote(n, groupKey, { userId: p.user_id, source: ctx.source }) });
		}
		if (creates.length) {
			const keys = await this.create(creates.map((c) => c.payload));
			creates.forEach((c, i) => (noteMap[c.src] = keys[i]));
			rep.notesCreated += creates.length;
		}

		// Highlights and comments, as one note.
		let annotNote = row?.annot_note ?? null;
		const who = p.display_name || p.username || 'a member';
		// A no-key group's row is named after the group, so the note names the group's owner instead: the name they gave
		// Zotero user name, else their name, as the paper itself says (and remembered); none known, no name.
		let from: string | null = p.display_name || p.username || null;
		if (p.via === 'amybo') {
			const by = src.meta?.createdByUser;
			const seen = by && by.id === p.owner_id ? by.username?.trim() || by.name?.trim() || null : null;
			if (seen && seen !== p.owner_name) {
				await updatePerson(this.db, p.user_id, { owner_name: seen });
				p.owner_name = seen;
			}
			from = seen || p.owner_name || null;
		}
		const cut = { capped: false };
		const html = annotationsNote(annotations, from, cut);
		let wroteNote = false;
		if (html) {
			const payload: ZoteroData = { itemType: 'note', parentItem: groupKey, note: html, tags: [], collections: [], relations: {} };
			const existing = annotNote ? await this.look.byKey(annotNote) : undefined;
			if (existing && !existing.trashed) {
				const next = { ...payload, tags: existing.data.tags ?? [], relations: existing.data.relations ?? {} };
				if (differs(next, existing.data)) {
					await this.put(existing, next);
					rep.highlightNotes++;
					wroteNote = true;
				}
			} else if (!annotNote) {
				annotNote = (await this.create([payload]))[0];
				rep.highlightNotes++;
				wroteNote = true;
			}
		} else if (annotNote) {
			// Every highlight and comment is gone from the paper: the note this sync made goes too (a note someone else binned or
			// deleted in the group is left as it is).
			const existing = await this.look.byKey(annotNote);
			if (existing && !existing.trashed) {
				await this.remove(existing);
				annotNote = null;
			}
		}
		// The admin is told once a paper, the first time its highlights note is shortened.
		if (cut.capped && !row?.capped) {
			await notifyAdmin(this.env, `Zotero sync: highlights shortened on a paper from ${who}`, [
				`Paper: ${title}`,
				'The highlight text on this paper was shortened in the AMYBO group.',
			]);
		}
		await putItem(this.db, { ...base, group_key: groupKey, state: 'synced', reason: null, title, children: JSON.stringify(childKeys), pushed_tags: JSON.stringify(srcTags), synced_at: nowIso(), removed_at: null, notes: JSON.stringify(noteMap), annot_note: annotNote, payload_hash: await hashHex(canon(src.data)), folders: JSON.stringify(folderKeys), unmatched, capped: cut.capped || row?.capped ? 1 : null });
	}

	/** POST new objects to the group, only if the group has not changed since the index was read (else StaleIndex). */
	private async create(payloads: ZoteroData[]): Promise<string[]> {
		const gk = this.env.ZOTERO_GROUP_KEY!;
		if (this.wrote) await this.refreshIndex();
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
		// Safe to move on: the write's If-Unmodified-Since-Version held, so nobody else changed the group in between.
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

	/** Delete one group object, only if it is still the version the index holds. */
	private async remove(entry: GroupEntry) {
		const gk = this.env.ZOTERO_GROUP_KEY!;
		try {
			await this.group(() => this.client.request('DELETE', `/groups/${this.G}/items/${entry.key}`, gk, { headers: { 'If-Unmodified-Since-Version': String(entry.version) }, okStatuses: [404] }));
		} catch (e) {
			if (e instanceof ZoteroHttpError && e.status === 412) throw new StaleIndex(`${entry.key} changed in the group meanwhile`);
			throw e;
		}
		this.wrote = true;
		await dropIndex(this.db, [entry.key]);
	}

	/** Replace one group object, only if it is still the version the index holds. */
	private async put(entry: GroupEntry, payload: ZoteroData) {
		const gk = this.env.ZOTERO_GROUP_KEY!;
		try {
			const r = await this.group(() =>
				this.client.request('PUT', `/groups/${this.G}/items/${entry.key}`, gk, { body: { ...payload, key: entry.key, version: entry.version }, headers: { 'If-Unmodified-Since-Version': String(entry.version) } }),
			);
			const v = r.version ?? entry.version + 1;
			// Not this.groupVersion: see `wrote`.
			this.wrote = true;
			await putIndex(this.db, [{ key: entry.key, version: v, data: { ...entry.data, ...payload, key: entry.key, version: v } }]);
		} catch (e) {
			// Changed in the group meanwhile: the next run reads it again and tries then.
			if (e instanceof ZoteroHttpError && e.status === 412) throw new StaleIndex(`${entry.key} changed in the group meanwhile`);
			throw e;
		}
	}
}
