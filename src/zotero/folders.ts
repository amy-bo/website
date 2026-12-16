// Zotero sync: sub-folders. A paper's folders under the person's "AMYBO closed" are matched to the AMYBO group's own
// folders (collections), so its group copy lands where it belongs. Martin, 10 Dec 2026: "all sub-folders should be read
// and where they match the records should be brought into the matching folders. Where there isn't a matching folder can
// it do something sensible so we don't end up with many duplicate folders?" So: no group folder is ever made, except one
// "Incoming closed access" folder (ZOTERO_INCOMING_COLLECTION) for papers whose folder has no match, reported to the
// admin so a group folder can be made or renamed once.

export interface Folder {
	key: string;
	name: string;
	parent: string | null;
}
export type FolderTree = Map<string, Folder>;

/** Zotero's collections, as /collections returns them. */
export function folderTree(list: { key: string; data: { name: string; parentCollection?: string | false | null } }[]): FolderTree {
	return new Map(list.map((c) => [c.key, { key: c.key, name: String(c.data.name ?? ''), parent: c.data.parentCollection || null }]));
}

/**
 * Names compared forgivingly: case, accents, surrounding spaces and punctuation ignored, "&" read as "and", and a
 * trailing plural "s" dropped ("Yeasts" = "yeast", "Fermentation & Yeast" = "fermentation and yeast"; "Glass" stays).
 */
export function normName(name: string): string {
	let s = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, ' and ');
	s = s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
	if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
	return s || name.trim().toLowerCase();
}

/** The folder and all the folders under it, at any depth. */
export function subtree(tree: FolderTree, root: string): Set<string> {
	const out = new Set<string>([root]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const f of tree.values()) if (f.parent && out.has(f.parent) && !out.has(f.key)) { out.add(f.key); grew = true; }
	}
	return out;
}

/** Folder names from just under `root` down to `key` (root itself: []). Null if `key` is not under `root`. */
export function pathUnder(tree: FolderTree, root: string, key: string): string[] | null {
	const names: string[] = [];
	const seen = new Set<string>();
	for (let k: string | null = key; k !== root; k = tree.get(k)?.parent ?? null) {
		if (!k || seen.has(k) || !tree.has(k)) return null;
		seen.add(k);
		names.unshift(tree.get(k)!.name);
	}
	return names;
}

/** Folder names from the top of the library down to `key`. */
export function fullPath(tree: FolderTree, key: string): string[] {
	const names: string[] = [];
	const seen = new Set<string>();
	for (let f = tree.get(key); f && !seen.has(f.key); f = f.parent ? tree.get(f.parent) : undefined) {
		seen.add(f.key);
		names.unshift(f.name);
	}
	return names;
}

export const PATH_SEP = ' › ';
export const showPath = (path: string[]) => path.join(PATH_SEP);
export const readPath = (s: string) => s.split(PATH_SEP);

export interface FolderMatch {
	key: string;
	/** path: the whole path matched from the group's top; name: the folder's name, the only one in the group. */
	how: 'path' | 'name';
	/** How many of the path's folders the match covers (the path's length: a full match; fewer: an ancestor). */
	depth: number;
}

/**
 * The group folder for a path of folder names under AMYBO closed (e.g. ["Fermentation", "Yeast"]):
 * 1. the same path from the top of the group;
 * 2. else the deepest folder's name, if exactly one group folder anywhere has it;
 * 3. else the same two tests for each ancestor in turn, nearest first.
 * Null: nothing on the path matches.
 */
export function matchFolder(group: FolderTree, path: string[]): FolderMatch | null {
	if (!path.length) return null;
	const byPath = new Map<string, string>();
	const byName = new Map<string, string[]>();
	for (const f of group.values()) {
		byPath.set(fullPath(group, f.key).map(normName).join('/'), f.key);
		const n = normName(f.name);
		byName.set(n, [...(byName.get(n) ?? []), f.key]);
	}
	const want = path.map(normName);
	for (let depth = want.length; depth > 0; depth--) {
		const p = byPath.get(want.slice(0, depth).join('/'));
		if (p) return { key: p, how: 'path', depth };
		const n = byName.get(want[depth - 1]);
		if (n?.length === 1) return { key: n[0], how: 'name', depth };
	}
	return null;
}

/** A group folder by name (the Incoming folder): top-level first. */
export function findFolderByName(group: FolderTree, name: string): string | null {
	const n = normName(name);
	const hits = [...group.values()].filter((f) => normName(f.name) === n).sort((a, b) => Number(!!a.parent) - Number(!!b.parent));
	return hits[0]?.key ?? null;
}

export interface Filing {
	/** Group folders the paper belongs in (matched folders, the Incoming folder, ZOTERO_GROUP_COLLECTION for the root). */
	targets: string[];
	/** Paths under AMYBO closed with no full match ("Fermentation › Yeast"): reported to the admin. */
	unmatched: string[];
	/** Whether the Incoming folder is among the targets. */
	incoming: boolean;
}

/**
 * Where a paper goes, from the folders it is in under AMYBO closed (several, if it sits in several). `incomingKey` is
 * asked for only when needed (it may have to be made); null: never Incoming.
 */
export async function fileInto(o: { paths: string[][]; group: FolderTree; rootCollection?: string | null; incomingKey: (() => Promise<string>) | null }): Promise<Filing> {
	const targets = new Set<string>();
	const unmatched: string[] = [];
	let incoming = false;
	for (const path of o.paths) {
		if (!path.length) {
			if (o.rootCollection) targets.add(o.rootCollection);
			continue;
		}
		const m = matchFolder(o.group, path);
		if (m) targets.add(m.key);
		if (!m || m.depth < path.length) unmatched.push(showPath(path));
		if (!m) incoming = true;
	}
	// incomingKey null: the copy is already filed (by hand, or before): it is not put into Incoming as well.
	if (incoming && o.incomingKey) targets.add(await o.incomingKey());
	else incoming = false;
	return { targets: [...targets].sort(), unmatched: [...new Set(unmatched)].sort(), incoming };
}
