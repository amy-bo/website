// Zotero sync: the D1 tables (eventsandeye/migrations/0018_zotero_sync.sql, 0019_zotero_adaptive.sql, 0021_zotero_folders.sql, 0022_zotero_source.sql, 0023_zotero_highlights_once.sql, 0024_zotero_owner_name.sql).
import type { D1Database } from '@cloudflare/workers-types';
import { type GroupEntry, type GroupLookup, groupEntry, type ZoteroData } from './core';

export interface PersonRow {
	user_id: number;
	username: string | null;
	display_name: string | null;
	key_enc: string | null;
	key_hash: string | null;
	stop_hash: string | null;
	collection_key: string | null;
	status: string;
	stop_reason: string | null;
	lib_version: number;
	target_version: number | null;
	pending: string | null;
	next_due: number;
	created_at: string;
	updated_at: string;
	last_ok_at: string | null;
	last_error: string | null;
	/** Epoch ms of the last check that found a change (migration 0019): drives the adaptive schedule. */
	last_change_at?: number | null;
	/** The wake token's hash and the last wake (migration 0020). */
	wake_hash?: string | null;
	woken_at?: number | null;
	/** Migration 0021: folder keys under AMYBO closed at the last check; a first full look in progress; failures per paper. */
	subtree?: string | null;
	scan?: string | null;
	failures?: string | null;
	/** Migration 0022: "users/<id>" or "groups/<id>"; null = "users/<user_id>". */
	source?: string | null;
	/** Migration 0022: 'amybo' for a group shared with the AMYBO account (no key; user_id is -<group id>); else a key. */
	via?: string | null;
	owner_id?: number | null;
	/** Migration 0024: a no-key group's owner as Zotero names them (name, else user name), for the highlights note. */
	owner_name?: string | null;
}
export interface ItemRow {
	user_id: number;
	source_key: string;
	group_key: string | null;
	state: string;
	reason: string | null;
	title: string | null;
	notes: string | null;
	annot_note: string | null;
	children: string | null;
	pushed_tags: string | null;
	payload_hash: string | null;
	synced_at: string | null;
	removed_at: string | null;
	/** Migration 0021: the person's folders the paper was in (JSON keys), and its unmatched folder paths (JSON). */
	folders?: string | null;
	unmatched?: string | null;
	/** Migration 0023: 1 once the admin has been told the paper's highlights note was shortened. */
	capped?: number | null;
}

export const nowIso = () => new Date().toISOString();
export const parseJson = <T>(s: string | null | undefined, fallback: T): T => {
	if (!s) return fallback;
	try {
		return JSON.parse(s) as T;
	} catch {
		return fallback;
	}
};

export async function getMeta(db: D1Database, name: string): Promise<string | null> {
	return ((await db.prepare('SELECT value FROM zotero_meta WHERE name = ?').bind(name).first<{ value: string }>())?.value ?? null);
}
export async function setMeta(db: D1Database, name: string, value: string | null) {
	if (value == null) await db.prepare('DELETE FROM zotero_meta WHERE name = ?').bind(name).run();
	else await db.prepare('INSERT INTO zotero_meta (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value').bind(name, value).run();
}
export async function log(db: D1Database, userId: number | null, kind: string, detail: string) {
	await db.prepare('INSERT INTO zotero_log (at, user_id, kind, detail) VALUES (?, ?, ?, ?)').bind(nowIso(), userId, kind, detail.slice(0, 2000)).run();
}

// ---------- group index ----------

type IndexRow = { group_key: string; version: number; parent: string | null; item_type: string; doi: string | null; title_key: string | null; same_as: string | null; trashed: number; data: string };
const fromRow = (r: IndexRow): GroupEntry => ({
	key: r.group_key, version: r.version, parent: r.parent, itemType: r.item_type, doi: r.doi, titleKey: r.title_key,
	sameAs: parseJson<string[]>(r.same_as, []), trashed: !!r.trashed, data: parseJson<ZoteroData>(r.data, {}),
});

/**
 * Up to 100 group objects a query (one JSON parameter, unpacked with json_each): building the index for a group of
 * thousands is a few dozen D1 queries, not one a paper.
 */
export async function putIndex(db: D1Database, objs: { key: string; version: number; data: ZoteroData }[]) {
	const rows = objs
		.filter((o) => o.data.itemType !== 'attachment' && o.data.itemType !== 'annotation')
		.map((o) => {
			const e = groupEntry(o);
			return { k: e.key, v: e.version, p: e.parent, t: e.itemType, d: e.doi, tk: e.titleKey, s: JSON.stringify(e.sameAs), x: e.trashed ? 1 : 0, j: JSON.stringify(e.data) };
		});
	for (let i = 0; i < rows.length; i += 100) {
		await db
			.prepare(`INSERT INTO zotero_group_index (group_key, version, parent, item_type, doi, title_key, same_as, trashed, data)
				SELECT json_extract(value, '$.k'), json_extract(value, '$.v'), json_extract(value, '$.p'), json_extract(value, '$.t'), json_extract(value, '$.d'),
				json_extract(value, '$.tk'), json_extract(value, '$.s'), json_extract(value, '$.x'), json_extract(value, '$.j') FROM json_each(?) WHERE true
				ON CONFLICT (group_key) DO UPDATE SET version = excluded.version, parent = excluded.parent, item_type = excluded.item_type, doi = excluded.doi,
				title_key = excluded.title_key, same_as = excluded.same_as, trashed = excluded.trashed, data = excluded.data`)
			.bind(JSON.stringify(rows.slice(i, i + 100)))
			.run();
	}
}
export async function dropIndex(db: D1Database, keys: string[]) {
	for (let i = 0; i < keys.length; i += 500) await db.prepare('DELETE FROM zotero_group_index WHERE group_key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(keys.slice(i, i + 500))).run();
}
export async function indexSize(db: D1Database): Promise<number> {
	return (await db.prepare('SELECT COUNT(*) AS n FROM zotero_group_index').first<{ n: number }>())?.n ?? 0;
}

/** Lookups over the index. same_as is a JSON array; instr narrows, the exact check is in JS. */
export function indexLookup(db: D1Database): GroupLookup {
	const many = async (sql: string, v: string) => ((await db.prepare(sql).bind(v).all<IndexRow>()).results ?? []).map(fromRow);
	return {
		async byKey(key) {
			const r = await db.prepare('SELECT * FROM zotero_group_index WHERE group_key = ?').bind(key).first<IndexRow>();
			return r ? fromRow(r) : undefined;
		},
		async bySameAs(uri) {
			// instr, not LIKE: D1 refuses LIKE patterns over 50 bytes ("LIKE or GLOB pattern too complex"), and a group
			// item's URI in quotes with the wildcards is longer than that (found live, 10 Dec 2026).
			return (await many('SELECT * FROM zotero_group_index WHERE instr(same_as, ?) > 0', JSON.stringify(uri))).filter((e) => e.sameAs.includes(uri));
		},
		byDoi: (doi) => many('SELECT * FROM zotero_group_index WHERE doi = ? AND parent IS NULL', doi),
		byTitle: (tk) => many('SELECT * FROM zotero_group_index WHERE title_key = ? AND parent IS NULL', tk),
	};
}

// ---------- people and items ----------

export async function getPerson(db: D1Database, userId: number) {
	return db.prepare('SELECT * FROM zotero_people WHERE user_id = ?').bind(userId).first<PersonRow>();
}
export async function updatePerson(db: D1Database, userId: number, set: Partial<PersonRow>) {
	const cols = Object.keys(set);
	if (!cols.length) return;
	await db.prepare(`UPDATE zotero_people SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE user_id = ?`).bind(...cols.map((c) => (set as Record<string, unknown>)[c] ?? null), nowIso(), userId).run();
}
export async function itemRows(db: D1Database, userId: number): Promise<Map<string, ItemRow>> {
	const rows = (await db.prepare('SELECT * FROM zotero_items WHERE user_id = ?').bind(userId).all<ItemRow>()).results ?? [];
	return new Map(rows.map((r) => [r.source_key, r]));
}
export async function putItem(db: D1Database, row: ItemRow) {
	await db
		.prepare(`INSERT INTO zotero_items (user_id, source_key, group_key, state, reason, title, notes, annot_note, children, pushed_tags, payload_hash, synced_at, removed_at, folders, unmatched, capped)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (user_id, source_key) DO UPDATE SET group_key = excluded.group_key, state = excluded.state, reason = excluded.reason, title = excluded.title,
			notes = excluded.notes, annot_note = excluded.annot_note, children = excluded.children, pushed_tags = excluded.pushed_tags,
			payload_hash = excluded.payload_hash, synced_at = excluded.synced_at, removed_at = excluded.removed_at, folders = excluded.folders, unmatched = excluded.unmatched, capped = excluded.capped`)
		.bind(row.user_id, row.source_key, row.group_key, row.state, row.reason, row.title, row.notes, row.annot_note, row.children, row.pushed_tags, row.payload_hash, row.synced_at, row.removed_at, row.folders ?? null, row.unmatched ?? null, row.capped ?? null)
		.run();
}
