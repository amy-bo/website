// Zotero sync: the sign-up page's API (functions/api/zotero/). Public, no sign-in: the Zotero key itself proves who the
// person is, and every answer is about that key only.
//   POST /api/zotero/check  {key}            what the key can do, the "AMYBO closed" collection and what would sync
//   POST /api/zotero/start  {key}            start syncing: the key is stored encrypted; answers a stop token
//   POST /api/zotero/stop   {token} | {key}  stop: the key is deleted at once
//   POST /api/zotero/status {token}          whether it is syncing, and how far it has got
//   POST /api/zotero/wake   {wake}           the "Open Zotero" link: check this person at the next cron run (within 5
//                                            minutes) and every 5 minutes for the next hour. At most once a minute.
// Requests are JSON only (a cross-site form cannot send them) and limited per address.
import { notifyEmail } from '../../eventsandeye/src/env';
import { randomToken } from '../../eventsandeye/src/util';
import { ZoteroClient, ZoteroHttpError, ZoteroPause } from './api';
import { classifyKey, COLLECTION_NAME, isGroupSource, encryptKey, findGroupCopy, isKeyShape, type KeyInfo, keyHash, stopHash, wakeHash, ZoteroUserError, type ZoteroData, hashHex } from './core';
import { getMeta, getPerson, indexLookup, indexSize, log, nowIso, parseJson, type PersonRow } from './db';
import { amyboMembers, findCollections, type GroupData, otherMembers, type ZoteroEnv } from './sync';

export type Ctx = EventContext<ZoteroEnv, string, Record<string, unknown>>;
export interface ServerOptions {
	fetch?: typeof fetch;
	now?: () => number;
}
/** A person can wake their sync at most this often. */
export const WAKE_EVERY_MS = 60_000;
/** Key checks and sign-ups per address per hour. */
export const MAX_CHECKS_PER_HOUR = 30;
/** Papers listed on the page (the sync itself has no limit). */
const PREVIEW_MAX = 300;

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

export function handle(fn: (ctx: Ctx, o: ServerOptions) => Promise<unknown>, o: ServerOptions = {}) {
	return async (ctx: Ctx): Promise<Response> => {
		try {
			const r = await fn(ctx, o);
			return r instanceof Response ? r : json(r);
		} catch (e) {
			if (e instanceof ZoteroUserError) return json({ ok: false, error: e.message }, e.status);
			if (e instanceof ZoteroPause) return json({ ok: false, error: 'Zotero is busy just now. Please try again in a few minutes.' }, 503);
			console.error('zotero', e instanceof Error ? e.message : e);
			return json({ ok: false, error: `Something went wrong. Please try again, or email ${notifyEmail(ctx.env)}.` }, 500);
		}
	};
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
	if (!(request.headers.get('content-type') || '').includes('application/json')) throw new ZoteroUserError('Expected JSON.', 415);
	const text = await request.text();
	if (text.length > 4000) throw new ZoteroUserError('Request too large.', 413);
	try {
		const v = JSON.parse(text);
		if (v && typeof v === 'object' && !Array.isArray(v)) return v;
	} catch {}
	throw new ZoteroUserError('Invalid JSON.');
}

async function limit(ctx: Ctx) {
	const ip = ctx.request.headers.get('cf-connecting-ip') || 'unknown';
	const ipKey = await hashHex(`zotero-ip:${ctx.env.TOKEN_SECRET ?? ''}:${ip}`);
	const hour = Math.floor(Date.now() / 3_600_000);
	const db = ctx.env.DB;
	await db.prepare('DELETE FROM zotero_attempts WHERE hour < ?').bind(hour - 1).run();
	const row = await db.prepare('INSERT INTO zotero_attempts (ip_key, hour, n) VALUES (?, ?, 1) ON CONFLICT (ip_key, hour) DO UPDATE SET n = n + 1 RETURNING n').bind(ipKey, hour).first<{ n: number }>();
	if ((row?.n ?? 0) > MAX_CHECKS_PER_HOUR) throw new ZoteroUserError('Too many tries from here this hour. Please wait a while and try again.', 429);
}

function readKey(body: Record<string, unknown>): string {
	const key = typeof body.key === 'string' ? body.key.trim() : '';
	if (!isKeyShape(key)) throw new ZoteroUserError('That does not look like a Zotero key: it should be 24 letters and numbers. Copy it again from zotero.org.');
	return key;
}

/**
 * What /groups/<id> says about the group a group key reads: its name, and why it may not be used. It must be the key
 * owner's own group (they are its owner), Group Type Private with the library readable by members only, and nobody else
 * in it but the AMYBO account (amyboUid, if known): anyone else's papers there would be shared as the owner's.
 */
export interface GroupInfo { id: number; name: string; problems: string[] }
export async function groupInfo(client: ZoteroClient, id: string, userId: number, key: string, amyboUid?: number): Promise<GroupInfo> {
	const g = (await client.get<{ data?: GroupData }>(`/groups/${id}`, key)).data?.data ?? {};
	const name = String(g.name ?? `group ${id}`);
	const problems: string[] = [];
	if (g.owner !== userId) problems.push(`"${name}" is not your own group: someone else owns it. Make a private group of your own for your closed-access papers, and a key that reads only that group.`);
	if (g.type !== 'Private' || g.libraryReading !== 'members') problems.push(`"${name}" is public: anyone can see its papers' details on zotero.org. In the group's Library Settings on zotero.org, set Group Type to Private and Library Reading to Any group member, press Save Settings, then press Check again.`);
	const others = otherMembers(g, amyboUid).filter((x) => x !== userId);
	if (others.length) problems.push(`${others.length} other ${others.length === 1 ? 'person is' : 'people are'} in "${name}". Their papers would be shared as yours, so only you may be in it: remove them in the group's Members Settings on zotero.org, or make a new group with only you in it.`);
	return { id: Number(id), name, problems };
}

/** The AMYBO account's Zotero user number, as the cron's last look at its groups found it (0 if not known). */
async function amyboUserId(ctx: Ctx): Promise<number> {
	return Number(await getMeta(ctx.env.DB, 'amybo_uid').catch(() => null)) || 0;
}

/** /keys/current, which kind of key it is, plus the collection (personal) or the group (group). Shared by check and start. */
async function inspect(key: string, o: ServerOptions, amyboGroupId: string, amyboUid?: number) {
	const client = new ZoteroClient({ fetch: o.fetch, budget: 12 });
	let info: KeyInfo;
	try {
		info = (await client.get<KeyInfo>('/keys/current', key)).data;
	} catch (e) {
		if (e instanceof ZoteroHttpError && (e.status === 403 || e.status === 404 || e.status === 401)) throw new ZoteroUserError('Zotero does not recognise this key. It may have been deleted, or not copied in full.');
		throw e;
	}
	if (!info || typeof info.userID !== 'number') throw new ZoteroUserError('Zotero did not say whose key this is. Please try again.');
	// Members only: the key's owner must be in the AMYBO group (a public group, so any valid key can read who is in it).
	const amybo = (await client.get<{ data?: GroupData }>(`/groups/${amyboGroupId}`, key)).data?.data ?? {};
	if (!amyboMembers(amybo).has(info.userID)) throw new ZoteroUserError(`Only members of the AMYBO Zotero group can share papers this way, and this Zotero account is not one yet. Join the group at https://www.zotero.org/groups/${amyboGroupId}, then try again.`);
	const access = classifyKey(info, amyboGroupId);
	const collections = access.ok && access.kind === 'personal' ? await findCollections(client, info.userID, key) : [];
	let group: GroupInfo | null = null;
	if (access.ok && access.source && isGroupSource(access.source)) {
		const id = access.source.slice('groups/'.length);
		// Fails closed: a group whose settings cannot be read is not used.
		group = await groupInfo(client, id, info.userID, key, amyboUid).catch(() => ({ id: Number(id), name: `group ${id}`, problems: ['Zotero would not tell us about this group just now, so we cannot check that it is private and yours alone. Please try again in a minute.'] }));
		if (group.problems.length) {
			access.problems.push(...group.problems);
			access.ok = false;
		}
	}
	return { client, info, access, collections, group };
}

export async function postCheck(ctx: Ctx, o: ServerOptions) {
	const body = await readBody(ctx.request);
	await limit(ctx);
	const key = readKey(body);
	const gid = ctx.env.ZOTERO_GROUP_ID || '6719845';
	const { client, info, access, collections, group } = await inspect(key, o, gid, await amyboUserId(ctx));
	const person = await getPerson(ctx.env.DB, info.userID);
	const out = {
		ok: true,
		user: { id: info.userID, name: info.displayName || info.username || String(info.userID) },
		access,
		/** "personal": AMYBO closed in their personal library; "group": all of their own private group. */
		kind: access.kind,
		group: group ? { id: group.id, name: group.name } : null,
		syncing: person?.status === 'active' || person?.status === 'no-collection',
		collection: null as null | { key: string; name: string; others: number; papers: { title: string; who: string; year: string; doi: string; status: string }[]; total: number; truncated: boolean },
	};
	if (!access.ok || (!collections.length && !group)) return out;
	const c = group ? { key: '*', name: group.name } : collections[0];
	const path = group ? `/groups/${group.id}/items/top` : `/users/${info.userID}/collections/${c.key}/items/top`;
	const top = await client.getAll<{ key: string; data: ZoteroData; meta?: { creatorSummary?: string; parsedDate?: string } }>(`${path}?format=json&sort=title`, key, { max: PREVIEW_MAX });
	const groupKnown = (await indexSize(ctx.env.DB)) > 0;
	const look = indexLookup(ctx.env.DB);
	const papers = [];
	for (const it of top?.items ?? []) {
		let status = 'new: will be added';
		if (it.data.itemType === 'attachment') status = 'a file on its own: skipped';
		else if (groupKnown) {
			const row = await ctx.env.DB.prepare('SELECT group_key, state FROM zotero_items WHERE user_id = ? AND source_key = ?').bind(info.userID, it.key).first<{ group_key: string | null; state: string }>();
			const m = await findGroupCopy(it, access.source!, gid, look, row?.group_key);
			status = m.kind === 'none' ? 'new: will be added'
				: m.kind === 'same-doi' || m.kind === 'same-title' ? 'already in the group, not linked: left alone (tell Martin)'
				: m.kind === 'group-deleted' ? 'deleted from the group: not added again'
				: 'already in the group: kept up to date';
		} else if (it.data.relations && JSON.stringify(it.data.relations).includes(`/groups/${gid}/items/`)) status = 'already in the group: kept up to date';
		papers.push({ title: String(it.data.title || '(untitled)').replace(/<[^>]+>/g, '').slice(0, 200), who: it.meta?.creatorSummary ?? '', year: it.meta?.parsedDate?.slice(0, 4) ?? '', doi: String(it.data.DOI ?? ''), status });
	}
	out.collection = { key: c.key, name: c.name, others: Math.max(0, collections.length - 1), papers, total: top?.items.length ?? 0, truncated: (top?.items.length ?? 0) >= PREVIEW_MAX };
	return out;
}

export async function postStart(ctx: Ctx, o: ServerOptions) {
	const body = await readBody(ctx.request);
	await limit(ctx);
	const key = readKey(body);
	if (!ctx.env.ZOTERO_KEY_SECRET) throw new ZoteroUserError('Syncing is not switched on yet. Please try again later.', 503);
	const { info, access, collections, group } = await inspect(key, o, ctx.env.ZOTERO_GROUP_ID || '6719845', await amyboUserId(ctx));
	if (!access.ok || !access.source) throw new ZoteroUserError(`This key can't be used yet. ${access.problems.join(' ')}`);
	const source = access.source;
	const db = ctx.env.DB;
	const token = randomToken(24);
	// The wake token: its own secret, so a bookmarked "Open Zotero" link can never stop the sync.
	const wake = randomToken(24);
	const now = nowIso();
	const set = {
		username: info.username ?? null, display_name: info.displayName ?? null, key_enc: await encryptKey(ctx.env.ZOTERO_KEY_SECRET, key), key_hash: await keyHash(key), stop_hash: await stopHash(token), wake_hash: await wakeHash(wake),
		collection_key: group ? null : collections[0]?.key ?? null, status: group || collections.length ? 'active' : 'no-collection',
	};
	// One sign-up per Zotero user. Signing up again with the other kind of key replaces the first: the papers from the
	// old source keep their group copies, no longer updated, and the new source starts from scratch.
	const before = await getPerson(db, info.userID);
	if (before && (before.source || `users/${info.userID}`) !== source) {
		await db.prepare("UPDATE zotero_items SET state = 'removed', removed_at = ? WHERE user_id = ? AND state <> 'removed'").bind(nowIso(), info.userID).run();
		await db.prepare('UPDATE zotero_people SET lib_version = 0, target_version = NULL, pending = NULL, scan = NULL, subtree = NULL, failures = NULL WHERE user_id = ?').bind(info.userID).run();
		await log(db, info.userID, 'source-changed', `${before.source || `users/${info.userID}`} -> ${source}`);
		// Their old group, if it was also shared the no-key way, stays off (as if stopped), not picked up again by the look.
		if (before.source && isGroupSource(before.source)) await db.prepare("UPDATE zotero_people SET status = 'stopped', stop_reason = 'the owner switched to another way', updated_at = ? WHERE via = 'amybo' AND source = ? AND status = 'covered'").bind(nowIso(), before.source).run();
	}
	// A key already used by someone else's row cannot happen (keys belong to one user), but a re-used key from an earlier
	// sign-up of the same person is fine: the row is theirs.
	await db.prepare('UPDATE zotero_people SET key_hash = NULL WHERE key_hash = ? AND user_id <> ?').bind(set.key_hash, info.userID).run();
	await db
		.prepare(`INSERT INTO zotero_people (user_id, username, display_name, key_enc, key_hash, stop_hash, collection_key, status, stop_reason, lib_version, pending, next_due, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, 0, ?, ?)
			ON CONFLICT (user_id) DO UPDATE SET username = excluded.username, display_name = excluded.display_name, key_enc = excluded.key_enc, key_hash = excluded.key_hash,
			stop_hash = excluded.stop_hash, collection_key = excluded.collection_key, status = excluded.status, stop_reason = NULL, next_due = 0, updated_at = excluded.updated_at,
			lib_version = CASE WHEN zotero_people.collection_key IS excluded.collection_key THEN zotero_people.lib_version ELSE 0 END`)
		.bind(info.userID, set.username, set.display_name, set.key_enc, set.key_hash, set.stop_hash, set.collection_key, set.status, now, now)
		.run();
	await db.prepare('UPDATE zotero_people SET wake_hash = ?, woken_at = NULL, source = ? WHERE user_id = ?').bind(set.wake_hash, source, info.userID).run();
	// The same group shared the no-key way too (the AMYBO account added to it): the key's sign-up takes over.
	// (A group the admin blocked stays blocked.)
	if (group) await db.prepare("UPDATE zotero_people SET status = 'covered', updated_at = ? WHERE via = 'amybo' AND source = ? AND status <> 'blocked'").bind(now, source).run();
	await log(db, info.userID, 'started', `${set.display_name || set.username || info.userID}: ${group ? `group ${group.id}` : collections.length ? COLLECTION_NAME : `no "${COLLECTION_NAME}" collection yet`}`);
	// collectionKey / groupId: for the "Zotero" link (src/zotero/wake-link.ts), which opens that collection or group.
	return { ok: true, token, wake, collectionKey: set.collection_key, groupId: group?.id ?? null, kind: access.kind, status: set.status, name: set.display_name || set.username || String(info.userID) };
}

async function personFor(ctx: Ctx, body: Record<string, unknown>): Promise<PersonRow | null> {
	const db = ctx.env.DB;
	if (typeof body.token === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(body.token)) return db.prepare('SELECT * FROM zotero_people WHERE stop_hash = ?').bind(await stopHash(body.token)).first<PersonRow>();
	if (typeof body.key === 'string' && isKeyShape(body.key.trim())) return db.prepare('SELECT * FROM zotero_people WHERE key_hash = ?').bind(await keyHash(body.key.trim())).first<PersonRow>();
	throw new ZoteroUserError('Paste your key, or open this page from the browser you started syncing in.');
}

export async function postStop(ctx: Ctx) {
	const body = await readBody(ctx.request);
	await limit(ctx);
	const p = await personFor(ctx, body);
	if (!p || !p.key_enc) return { ok: true, stopped: true, already: true };
	await ctx.env.DB.prepare("UPDATE zotero_people SET status = 'stopped', stop_reason = 'stopped by the person', key_enc = NULL, key_hash = NULL, stop_hash = NULL, wake_hash = NULL, pending = NULL, updated_at = ? WHERE user_id = ?").bind(nowIso(), p.user_id).run();
	// The same group shared the no-key way too: Stop means stop, so that row stops as well, and the AMYBO account's
	// hourly look does not start it again (only the owner signing up again, or taking the account out and adding it back).
	if (p.source && isGroupSource(p.source)) await ctx.env.DB.prepare("UPDATE zotero_people SET status = 'stopped', stop_reason = 'the owner stopped the sync', pending = NULL, scan = NULL, updated_at = ? WHERE via = 'amybo' AND source = ?").bind(nowIso(), p.source).run();
	await log(ctx.env.DB, p.user_id, 'stopped', 'pressed Stop syncing');
	return { ok: true, stopped: true };
}

export async function postStatus(ctx: Ctx) {
	const body = await readBody(ctx.request);
	const p = await personFor(ctx, body);
	if (!p) return { ok: true, status: 'unknown' };
	const counts = ((await ctx.env.DB.prepare('SELECT state, COUNT(*) AS n FROM zotero_items WHERE user_id = ? GROUP BY state').bind(p.user_id).all<{ state: string; n: number }>()).results ?? []).reduce((a: Record<string, number>, r: { state: string; n: number }) => ((a[r.state] = r.n), a), {} as Record<string, number>);
	// Folders under AMYBO closed with no match in the group, and how many of the person's papers came from each.
	const folders: Record<string, number> = {};
	for (const r of (await ctx.env.DB.prepare("SELECT unmatched FROM zotero_items WHERE user_id = ? AND unmatched IS NOT NULL AND state = 'synced'").bind(p.user_id).all<{ unmatched: string }>()).results ?? []) {
		for (const path of parseJson<string[]>(r.unmatched, [])) folders[path] = (folders[path] ?? 0) + 1;
	}
	const unmatched = Object.entries(folders).sort(([a], [b]) => a.localeCompare(b)).map(([path, papers]) => ({ path, papers }));
	return { ok: true, status: p.status, name: p.display_name || p.username, lastSync: p.last_ok_at, lastError: p.last_error, counts, unmatched };
}

/**
 * The "Open Zotero" link or button (src/zotero/wake-link.ts), which then opens their collection on zotero.org.
 * Makes them due now and active, so the cron (every 5 minutes)
 * checks them at its next run, people with recent activity first, and every ZOTERO_ACTIVE_MINUTES for the next
 * ZOTERO_ACTIVE_WINDOW_MINUTES; each change Zotero then reports extends that. Only the wake token's holder can wake that
 * one person: the token is random (24 bytes), stored only as a hash, and the answer names nobody. At most once a minute
 * per person, plus the per-address limit. The check itself runs in the cron Worker, which alone holds the group key.
 */
export async function postWake(ctx: Ctx, o: ServerOptions = {}) {
	const body = await readBody(ctx.request);
	await limit(ctx);
	const token = typeof body.wake === 'string' ? body.wake : '';
	if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new ZoteroUserError('That link is not complete. Open the whole link again.');
	const now = (o.now ?? Date.now)();
	const db = ctx.env.DB;
	const hash = await wakeHash(token);
	const woke = await db
		.prepare("UPDATE zotero_people SET last_change_at = ?, next_due = 0, woken_at = ?, updated_at = ? WHERE wake_hash = ? AND key_enc IS NOT NULL AND status IN ('active', 'no-collection') AND (woken_at IS NULL OR woken_at <= ?) RETURNING user_id")
		.bind(now, now, nowIso(), hash, now - WAKE_EVERY_MS)
		.first<{ user_id: number }>();
	if (woke) return { ok: true, woken: true };
	const known = await db.prepare("SELECT woken_at FROM zotero_people WHERE wake_hash = ? AND key_enc IS NOT NULL AND status IN ('active', 'no-collection')").bind(hash).first<{ woken_at: number | null }>();
	if (!known) throw new ZoteroUserError('This link does not wake anything: syncing may have stopped, or it was started again with a new link.', 404);
	return { ok: true, woken: false, already: true, retryInSeconds: Math.max(1, Math.ceil(((known.woken_at ?? 0) + WAKE_EVERY_MS - now) / 1000)) };
}
