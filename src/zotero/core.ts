// Zotero sync (amybo.org/zotero/sync): the pure parts. Checking a key's permissions, turning a person's paper into its
// AMYBO group copy (details only, never files), finding an existing linked copy so nothing is duplicated, and turning
// PDF highlights and comments into a note. No network, no database: see api.ts, sync.ts and server.ts.
//
// Linking: Zotero desktop treats two items as the same paper ("linked items") when either carries an owl:sameAs relation
// to the other's URI (http://zotero.org/users/<id>/items/<key> or http://zotero.org/groups/<id>/items/<key>). Dragging
// from My Library to a group stores it on the My Library item; this sync cannot write there (the key is read-only), so
// it stores it on the group copy. Either way a later drag by hand finds the linked copy and does not make another.

export const COLLECTION_NAME = 'AMYBO closed';
export const CLOSED_TAG = 'Closed Access';
export const SAME_AS = 'owl:sameAs';
export const NEW_KEY_URL = 'https://www.zotero.org/settings/keys/new';
export const KEYS_URL = 'https://www.zotero.org/settings/keys';

export class ZoteroUserError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

// ---------- the key ----------

export interface KeyInfo {
	userID: number;
	username?: string;
	displayName?: string;
	access?: {
		user?: { library?: boolean; files?: boolean; notes?: boolean; write?: boolean };
		groups?: Record<string, { library?: boolean; write?: boolean }>;
	};
}
export interface AccessCheck {
	ok: boolean;
	/** Must be fixed before syncing can start. */
	problems: string[];
	/** Fine, but more than the sync needs. */
	extras: string[];
}

/** Zotero keys are 24 letters and digits. */
export const isKeyShape = (key: unknown): key is string => typeof key === 'string' && /^[A-Za-z0-9]{24}$/.test(key);

export interface KeyKind extends AccessCheck {
	/** "users/<id>": AMYBO closed in their personal library. "groups/<id>": a private group of their own, all of it. */
	source: Source | null;
	kind: 'personal' | 'group' | null;
}

/**
 * Which of the two ways a key is meant for, and whether it will do (the organisers, 10 Dec 2026: "Let them use whichever they
 * prefer"). A personal-library key cannot be limited to one collection: it can read the whole personal library. A group
 * key with no personal access can read only that one group.
 * - Personal: "Allow library access" and "Allow notes access", no write (checkAccess).
 * - Group: no personal library access at all, Default Group Permissions None, and read-only on exactly one group that is
 *   not the AMYBO group.
 */
export function classifyKey(info: KeyInfo, amyboGroupId: number | string): KeyKind {
	const user = info.access?.user ?? {};
	if (user.library || user.notes || user.write || user.files) {
		const c = checkAccess(info);
		return { ...c, kind: 'personal', source: `users/${info.userID}` };
	}
	const groups = info.access?.groups ?? {};
	const problems: string[] = [];
	const extras: string[] = [];
	const ids = Object.keys(groups).filter((id) => id !== 'all' && groups[id]?.library);
	if (groups.all?.library || groups.all?.write) problems.push('It can read all your groups: set Default Group Permissions to None, and give read-only access to your one private group under Specific Groups.');
	if (Object.entries(groups).some(([, g]) => g.write)) problems.push('It can change a group: choose Read Only for your group. The sync only needs to read.');
	if (!ids.length && groups.all && !groups.all.library && !groups.all.write) problems.push('It cannot read any group: Default Group Permissions gives no library access. Set Default Group Permissions to None, and under Specific Groups choose Read Only for your one private group. (For a collection in your own library instead, tick "Allow library access" and "Allow notes access" under Personal Library.)');
	else if (!ids.length && !groups.all) problems.push('It cannot read anything: either tick "Allow library access" and "Allow notes access" under Personal Library, or give it read-only access to your one private group.');
	else if (ids.length > 1) problems.push(`It can read ${ids.length} groups: give it read-only access to just your one private group for AMYBO papers.`);
	else if (ids.length === 1 && ids[0] === String(amyboGroupId)) problems.push('That is the AMYBO group itself. Make a private group of your own for your closed-access papers, and a key that reads only that group.');
	const ok = problems.length === 0 && ids.length === 1;
	return { ok, problems, extras, kind: 'group', source: ids.length === 1 ? `groups/${ids[0]}` : null };
}

/** Read-only, own library and notes: what the sync needs, and no more than that may write anything. */
export function checkAccess(info: KeyInfo): AccessCheck {
	const user = info.access?.user ?? {};
	const groups = info.access?.groups ?? {};
	const problems: string[] = [];
	const extras: string[] = [];
	if (!user.library) problems.push('It cannot read your library: tick "Allow library access" under Personal Library.');
	if (!user.notes) problems.push('It cannot read your notes: tick "Allow notes access" under Personal Library.');
	if (user.write) problems.push('It can change your library: untick "Allow write access". The sync only needs to read.');
	const writable = Object.entries(groups).filter(([, g]) => g.write).map(([id]) => (id === 'all' ? 'all your groups' : `group ${id}`));
	if (writable.length) problems.push(`It can change ${writable.join(', ')}: set Default Group Permissions to None. The sync only needs to read your own library.`);
	else if (Object.values(groups).some((g) => g.library)) extras.push('It can also read your groups. It does not need to: Default Group Permissions can be None.');
	if (user.files) extras.push('It can also download your files. It does not need to, and never will: "Allow file access" can be unticked.');
	return { ok: problems.length === 0, problems, extras };
}

// ---------- URIs and relations ----------

export const userItemUri = (userId: number | string, key: string) => `http://zotero.org/users/${userId}/items/${key}`;
/**
 * Where a person's papers come from: "users/<id>" (their personal library, AMYBO closed in it) or "groups/<id>" (a private
 * group of their own, all of it). A number is a personal library.
 */
export type Source = string;
export const sourceOf = (s: Source | number): Source => (typeof s === 'number' ? `users/${s}` : s);
export const isGroupSource = (s: Source | number) => sourceOf(s).startsWith('groups/');
/** A source item's URI, as Zotero writes it in owl:sameAs: http://zotero.org/users/<id>/items/<key> or .../groups/<id>/... */
export const sourceItemUri = (s: Source | number, key: string) => `http://zotero.org/${sourceOf(s)}/items/${key}`;
export const groupItemUri = (groupId: number | string, key: string) => `http://zotero.org/groups/${groupId}/items/${key}`;

export type Relations = Record<string, string | string[]>;
export function relationList(relations: Relations | undefined, predicate = SAME_AS): string[] {
	const v = relations?.[predicate];
	return v == null ? [] : Array.isArray(v) ? v.map(String) : [String(v)];
}
/** The group item keys a source item's owl:sameAs points at (relations stored by a drag from My Library). */
export function groupKeysFromRelations(relations: Relations | undefined, groupId: number | string): string[] {
	const prefix = `http://zotero.org/groups/${groupId}/items/`;
	return relationList(relations).filter((u) => u.startsWith(prefix)).map((u) => u.slice(prefix.length)).filter((k) => /^[A-Z0-9]{8}$/.test(k));
}
/** Relations with one more owl:sameAs URI, kept in Zotero's own shape (a string for one, an array for several). */
export function withSameAs(relations: Relations | undefined, uri: string): Relations {
	const out: Relations = { ...(relations ?? {}) };
	const list = relationList(out);
	if (!list.includes(uri)) list.push(uri);
	out[SAME_AS] = list.length === 1 ? list[0] : list;
	return out;
}

// ---------- matching ----------

export const normDoi = (doi: unknown): string | null => {
	if (typeof doi !== 'string') return null;
	const d = doi.trim().toLowerCase().replace(/^(https?:\/\/)?(dx\.)?doi\.org\//, '').replace(/^doi:\s*/, '');
	return /^10\.\d{4,9}\/\S+$/.test(d) ? d : null;
};
/** Title (no markup, punctuation or case) and year, for spotting the same paper added separately. */
export function titleKey(title: unknown, date?: unknown): string | null {
	if (typeof title !== 'string') return null;
	const t = title.replace(/<[^>]+>/g, '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
	if (t.length < 12) return null;
	const year = typeof date === 'string' ? /\b(1[5-9]\d\d|20\d\d)\b/.exec(date)?.[1] ?? '' : '';
	return `${t}|${year}`;
}

/** What the group index knows about one group item (top-level item or note). */
export interface GroupEntry {
	key: string;
	version: number;
	parent: string | null;
	itemType: string;
	doi: string | null;
	titleKey: string | null;
	sameAs: string[];
	trashed: boolean;
	data: ZoteroData;
}
export interface GroupLookup {
	byKey(key: string): GroupEntry | undefined | Promise<GroupEntry | undefined>;
	/** Group items whose owl:sameAs points at this URI. */
	bySameAs(uri: string): GroupEntry[] | Promise<GroupEntry[]>;
	byDoi(doi: string): GroupEntry[] | Promise<GroupEntry[]>;
	byTitle(titleKey: string): GroupEntry[] | Promise<GroupEntry[]>;
}

export type Match =
	| { kind: 'mapped' | 'linked-from-source' | 'linked-from-group'; entry: GroupEntry }
	| { kind: 'group-deleted'; groupKey: string }
	| { kind: 'same-doi' | 'same-title'; entry: GroupEntry }
	| { kind: 'none' };

/**
 * The group copy of a source item, if there is one. In order: the copy this sync made or used before (zotero_items);
 * the source's own owl:sameAs (a drag from My Library, as for Martin's first 50); a group item's owl:sameAs pointing back
 * (made by this sync, or by a drag from the group); then the same DOI or title with no link (reported, never merged).
 */
export async function findGroupCopy(src: { key: string; data: ZoteroData }, source: Source | number, groupId: number | string, look: GroupLookup, mappedKey?: string | null): Promise<Match> {
	const live = (e: GroupEntry | undefined): e is GroupEntry => !!e && !e.trashed && e.parent == null;
	if (mappedKey) {
		const e = await look.byKey(mappedKey);
		if (live(e)) return { kind: 'mapped', entry: e };
		return { kind: 'group-deleted', groupKey: mappedKey };
	}
	for (const k of groupKeysFromRelations(src.data.relations, groupId)) {
		const e = await look.byKey(k);
		if (live(e)) return { kind: 'linked-from-source', entry: e };
	}
	const back = (await look.bySameAs(sourceItemUri(source, src.key))).filter(live);
	if (back.length) return { kind: 'linked-from-group', entry: back[0] };
	const doi = normDoi(src.data.DOI) ?? normDoi(doiFromExtra(src.data.extra));
	if (doi) {
		const same = (await look.byDoi(doi)).filter(live);
		if (same.length) return { kind: 'same-doi', entry: same[0] };
	}
	const tk = titleKey(src.data.title, src.data.date);
	if (tk) {
		const same = (await look.byTitle(tk)).filter(live);
		if (same.length) return { kind: 'same-title', entry: same[0] };
	}
	return { kind: 'none' };
}
const doiFromExtra = (extra: unknown) => (typeof extra === 'string' ? /^DOI:\s*(\S+)/im.exec(extra)?.[1] : undefined);

/** The index entry for one group object from the API. */
export function groupEntry(obj: { key: string; version: number; data: ZoteroData }): GroupEntry {
	const d = obj.data;
	return {
		key: obj.key,
		version: obj.version,
		parent: typeof d.parentItem === 'string' ? d.parentItem : null,
		itemType: String(d.itemType),
		doi: normDoi(d.DOI) ?? normDoi(doiFromExtra(d.extra)),
		titleKey: d.parentItem ? null : titleKey(d.title, d.date),
		sameAs: relationList(d.relations),
		trashed: !!d.deleted,
		data: d,
	};
}

// ---------- the group copy ----------

export type Tag = { tag: string; type?: number };
export interface ZoteroData {
	key?: string;
	version?: number;
	itemType?: string;
	parentItem?: string | false;
	tags?: Tag[];
	collections?: string[];
	relations?: Relations;
	deleted?: boolean | number;
	[field: string]: unknown;
}

/** Never copied from the source: identity, place in the person's library, and what Zotero sets itself. */
const NOT_COPIED = new Set(['key', 'version', 'collections', 'relations', 'tags', 'dateAdded', 'dateModified', 'parentItem', 'deleted', 'inPublications']);

const tagNames = (tags: Tag[] | undefined) => (tags ?? []).map((t) => t.tag.trim()).filter(Boolean);

/**
 * The group copy's tags: what the group has, minus source tags the person has since removed, plus the source's current
 * tags, plus Closed Access. Tags added in the group stay. Without a record of what was pushed before (Martin's first 50),
 * nothing is removed.
 */
export function mergeTags(groupTags: Tag[] | undefined, sourceTags: Tag[] | undefined, pushedBefore: string[] | null, extra: string[] = []): Tag[] {
	const src = tagNames(sourceTags);
	const drop = new Set((pushedBefore ?? []).filter((t) => !src.includes(t) && !extra.includes(t)));
	const out: Tag[] = [];
	const seen = new Set<string>();
	const add = (t: Tag) => {
		const name = t.tag.trim();
		if (!name || seen.has(name) || drop.has(name)) return;
		seen.add(name);
		out.push(t.type ? { tag: name, type: t.type } : { tag: name });
	};
	for (const t of groupTags ?? []) add(t);
	for (const t of sourceTags ?? []) add({ tag: t.tag });
	for (const t of extra) add({ tag: t });
	return out;
}

export interface MapOptions {
	userId: number;
	/** Where the paper comes from ("users/<id>" or "groups/<id>"); default the person's own library. */
	source?: Source;
	/** The group copy as it is now (update), or undefined (create). */
	existing?: ZoteroData;
	/** Source tags written last time (zotero_items.pushed_tags), or null. */
	pushedTags?: string[] | null;
	/** A group collection new copies go into (ZOTERO_GROUP_COLLECTION), if any. */
	newCollection?: string;
}

/**
 * The group copy of a top-level source item: every bibliographic field, creators, abstract, DOI and tags, plus the tag
 * Closed Access. Never attachments (they are not part of an item's data, and are never read or sent). On an update the
 * group copy keeps its own key, collections, relations and Date Added; on a create it gets the source's Date Added and
 * an owl:sameAs back to the source, so Zotero desktop links the two.
 */
export function mapItem(src: { key: string; data: ZoteroData }, o: MapOptions): ZoteroData {
	const out: ZoteroData = {};
	for (const [k, v] of Object.entries(src.data)) if (!NOT_COPIED.has(k)) out[k] = v;
	out.tags = mergeTags(o.existing?.tags, src.data.tags, o.pushedTags ?? null, [CLOSED_TAG]);
	if (o.existing) {
		out.collections = o.existing.collections ?? [];
		out.relations = o.existing.relations ?? {};
		if (o.existing.dateAdded) out.dateAdded = o.existing.dateAdded;
	} else {
		out.collections = o.newCollection ? [o.newCollection] : [];
		out.relations = withSameAs(undefined, sourceItemUri(o.source ?? o.userId, src.key));
		if (src.data.dateAdded) out.dateAdded = src.data.dateAdded;
	}
	return out;
}

/** A child note's group copy. Notes keep their own tags; no Closed Access tag (that is for papers). */
export function mapNote(src: { key: string; data: ZoteroData }, parentGroupKey: string, o: { userId: number; source?: Source; existing?: ZoteroData }): ZoteroData {
	return {
		itemType: 'note',
		parentItem: parentGroupKey,
		note: String(src.data.note ?? ''),
		tags: mergeTags(o.existing?.tags, src.data.tags, null),
		collections: [],
		relations: o.existing ? o.existing.relations ?? {} : withSameAs(undefined, sourceItemUri(o.source ?? o.userId, src.key)),
	};
}

/** Whether writing `next` would change anything in `current` (the fields `next` sets; tags as a set). */
export function differs(next: ZoteroData, current: ZoteroData): boolean {
	for (const [k, v] of Object.entries(next)) {
		if (k === 'key' || k === 'version') continue;
		const c = current[k];
		if (k === 'tags') {
			const a = tagNames(v as Tag[]).sort().join('\n'), b = tagNames(c as Tag[]).sort().join('\n');
			if (a !== b) return true;
		} else if (k === 'relations') {
			if (canon(relCanon(v as Relations)) !== canon(relCanon(c as Relations))) return true;
		} else if (k === 'collections') {
			if ([...((v as string[]) ?? [])].sort().join() !== [...((c as string[]) ?? [])].sort().join()) return true;
		} else if (canon(v ?? '') !== canon(c ?? '')) return true;
	}
	return false;
}
/** JSON with sorted keys, so equal objects compare equal. */
export function canon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
	if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
	return JSON.stringify(v);
}
/** Relations with every value as a sorted array (Zotero sends one as a string, several as an array). */
const relCanon = (r: Relations | undefined) => Object.fromEntries(Object.keys(r ?? {}).filter((k) => relationList(r, k).length).map((k) => [k, relationList(r, k).sort()]));

// ---------- highlights and comments ----------

export interface Annotation {
	key: string;
	data: ZoteroData & {
		annotationType?: string;
		annotationText?: string;
		annotationComment?: string;
		annotationPageLabel?: string;
		annotationSortIndex?: string;
	};
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const para = (s: string) => s.split(/\n+/).map((l) => l.trim()).filter(Boolean).map((l) => `<p>${esc(l)}</p>`).join('');

/** Quoted highlight text is kept short. */
export const QUOTE_WORDS_EACH = 50;
export const QUOTE_WORDS_PAPER = 300;
/** Text with no spaces (Chinese, Japanese, a PDF that lost its spaces) counts as one word, so length is bounded too: 8 characters to a word. */
export const QUOTE_CHARS_EACH = QUOTE_WORDS_EACH * 8;
export const QUOTE_CHARS_PAPER = QUOTE_WORDS_PAPER * 8;
const words = (s: string) => s.split(/\s+/).filter(Boolean);
/** The start of `text`: `maxWords` words and `maxChars` characters at most (whole characters, never half a surrogate pair). */
function shorten(text: string, maxWords: number, maxChars: number): { text: string; cut: boolean } {
	const w = words(text);
	let out = w.slice(0, Math.max(0, maxWords)).join(' ');
	let cut = w.length > maxWords;
	const chars = Array.from(out);
	if (chars.length > maxChars) {
		out = chars.slice(0, Math.max(0, maxChars)).join('').trimEnd();
		cut = true;
	}
	return { text: out, cut };
}

/**
 * One note holding every highlight and comment on the paper's attachments, in reading order, as text only (no images,
 * no file). Null when there are none. Highlighted text is kept short (QUOTE_WORDS_*, QUOTE_CHARS_*); comments and
 * page numbers are kept in full. `out.capped` says whether any text was cut short.
 */
export function annotationsNote(annotations: Annotation[], who: string | null, out?: { capped: boolean }): string | null {
	let wordsLeft = QUOTE_WORDS_PAPER;
	let charsLeft = QUOTE_CHARS_PAPER;
	let capped = false;
	const list = annotations
		.filter((a) => a.data.itemType === 'annotation' && !a.data.deleted)
		.sort((a, b) => String(a.data.annotationSortIndex ?? '').localeCompare(String(b.data.annotationSortIndex ?? '')));
	const parts: string[] = [];
	for (const a of list) {
		const d = a.data;
		const page = d.annotationPageLabel ? ` (p. ${esc(String(d.annotationPageLabel))})` : '';
		const text = String(d.annotationText ?? '').trim();
		const comment = String(d.annotationComment ?? '').trim();
		const tags = tagNames(d.tags);
		const tagLine = tags.length ? `<p>Tags: ${esc(tags.join(', '))}</p>` : '';
		const type = d.annotationType ?? 'highlight';
		if ((type === 'highlight' || type === 'underline') && text) {
			const q = shorten(text, Math.min(QUOTE_WORDS_EACH, wordsLeft), Math.min(QUOTE_CHARS_EACH, charsLeft));
			wordsLeft -= words(q.text).length;
			charsLeft -= Array.from(q.text).length;
			if (q.cut) capped = true;
			if (q.text) parts.push(`<blockquote><p>“${esc(q.text)}${q.cut ? ' …' : ''}”${page}</p></blockquote>${para(comment)}${tagLine}`);
			else parts.push(`<p>[Highlight${page}]</p>${para(comment)}${tagLine}`);
		}
		else if (type === 'image' || type === 'ink') parts.push(`<p>[${type === 'ink' ? 'Drawing' : 'Picture'}${page}]</p>${para(comment)}${tagLine}`);
		else if (comment) parts.push(`${para(comment)}${page ? `<p>${page.trim()}</p>` : ''}${tagLine}`);
	}
	if (out) out.capped = capped;
	if (!parts.length) return null;
	return `<div data-schema-version="9"><h1>Highlights and comments</h1>${parts.join('')}<p><em>Copied automatically from ${who ? `${esc(who)}'s ` : ''}Zotero by amybo.org. Edit them there: changes here are overwritten.</em></p></div>`;
}

// ---------- keys at rest ----------

const enc = new TextEncoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));

async function aesKey(secret: string | undefined) {
	if (!secret || secret.length < 32) throw new Error('ZOTERO_KEY_SECRET is missing or shorter than 32 characters');
	const raw = await crypto.subtle.digest('SHA-256', enc.encode(`amybo-zotero-key:${secret}`));
	return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
/** `v1.<iv>.<ciphertext>`: AES-256-GCM under a key derived from ZOTERO_KEY_SECRET. */
export async function encryptKey(secret: string | undefined, plain: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), enc.encode(plain));
	return `v1.${b64(iv)}.${b64(new Uint8Array(ct))}`;
}
export async function decryptKey(secret: string | undefined, stored: string): Promise<string> {
	const [v, iv, ct] = stored.split('.');
	if (v !== 'v1' || !iv || !ct) throw new Error('unknown key format');
	const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await aesKey(secret), unb64(ct));
	return new TextDecoder().decode(pt);
}
export async function hashHex(text: string): Promise<string> {
	const d = await crypto.subtle.digest('SHA-256', enc.encode(text));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export const keyHash = (key: string) => hashHex(`amybo-zotero-key-id:${key}`);
export const stopHash = (token: string) => hashHex(`amybo-zotero-stop:${token}`);
export const wakeHash = (token: string) => hashHex(`amybo-zotero-wake:${token}`);
