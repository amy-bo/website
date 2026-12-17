// DSP story pages (amybo.org/DSP/<EXPERIMENT>/<Name>): pure helpers, no database. See src/dsp/server.ts.

export class DspError extends Error {
	status: number;
	code: string;
	constructor(message: string, status = 400, code = 'bad_request') {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export type Role = 'owner' | 'viewer';
export const COLLS = ['views', 'notes', 'stories', 'writeups'] as const;
export type Coll = (typeof COLLS)[number];

/** Most saved documents are a few kB; a person's whole set of views, notes or stories must stay under this. */
export const MAX_DOC_BYTES = 200_000;
export const MAX_TITLE = 60;
export const MAX_BODY = 600;

/** "GLAS26DEC", "glas26dec" → "glas26dec". Experiment slugs as in the page's data files. */
export function cleanSlug(v: unknown): string {
	const s = String(v ?? '').trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(s)) throw new DspError('Unknown experiment.', 404, 'not_found');
	return s;
}

/** The name in the link: letters, digits, spaces, hyphens, underscores; compared in lower case. */
export function nameKey(v: unknown): string {
	return String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** A public name, as Remote's (2 to 24 characters: letters, digits, spaces, hyphens, underscores). */
export function checkName(v: unknown): { name: string; key: string } {
	const name = String(v ?? '').trim().replace(/\s+/g, ' ');
	if (!/^[\p{L}\p{N} _-]{2,24}$/u.test(name)) throw new DspError('Choose a name of 2 to 24 letters, digits, spaces, hyphens or underscores.', 400, 'bad_name');
	return { name, key: name.toLowerCase() };
}

/** Names a saved view of an experiment cannot have: they are parts of the site's own addresses, or would read as one. */
export const RESERVED_VIEW_NAMES = new Set([
	'all', 'amybo', 'api', 'admin', 'assets', 'blank', 'data', 'dev-login', 'dsp', 'edit', 'explorer', 'help', 'img', 'index', 'login', 'logout',
	'lab', 'media', 'new', 'none', 'reports', 'save', 'start', 'summary', 'view', 'views', 'writeup', 'writeups',
]);

/** A saved view's name, which is also the last part of its link (/DSP/<EXPERIMENT>/<view name>): the rules of a public
 * name (2 to 24 letters, digits, spaces, hyphens, underscores), and not one of the reserved names. */
export function checkViewName(v: unknown): { name: string; key: string } {
	const { name, key } = checkName(v);
	if (RESERVED_VIEW_NAMES.has(key)) throw new DspError(`"${name}" is part of the site's own addresses; choose another name for your view.`, 400, 'name_reserved');
	return { name, key };
}

export interface WriteupItem { id?: unknown; exp?: unknown; view?: unknown }

/**
 * Checks the named views in an author's write-up document before it is saved. Each view name must be a good view name,
 * used once per experiment in this document, not used by anyone else's view of the same experiment, and not anyone's
 * public name (that link already shows their write-up). Returns the items with each view name cleaned.
 * others: every other author's write-up items; isPerson: whether a lower-case name is someone's public name.
 */
export function checkWriteupViews(items: WriteupItem[], others: WriteupItem[], isPerson: (key: string) => boolean): WriteupItem[] {
	const seen = new Set<string>();
	const taken = new Set(others.filter((o) => o && typeof o.view === 'string' && o.view).map((o) => `${String(o.exp ?? 'glas26dec')}/${nameKey(o.view)}`));
	return items.map((it) => {
		if (!it || typeof it !== 'object' || it.view === undefined || it.view === null || it.view === '') return it;
		const { name, key } = checkViewName(it.view);
		const k = `${String(it.exp ?? 'glas26dec')}/${key}`;
		if (seen.has(k)) throw new DspError(`You have two views called "${name}"; give one another name.`, 409, 'name_taken');
		if (taken.has(k)) throw new DspError(`Someone else already has a view called "${name}" here; choose another name.`, 409, 'name_taken');
		if (isPerson(key)) throw new DspError(`"${name}" is someone's name, and that link shows their write-up; choose another name for your view.`, 409, 'name_taken');
		seen.add(k);
		return { ...it, view: name };
	});
}

/** One line of text: control characters out, spaces collapsed, cut to max. */
export function cleanLine(v: unknown, max: number): string {
	return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
export function cleanText(v: unknown, max: number): string {
	return String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

export function checkSuggestion(input: { title?: unknown; text?: unknown }): { title: string; key: string; body: string | null } {
	const raw = String(input.title ?? '').trim();
	if ([...raw].length > MAX_TITLE) throw new DspError(`Keep the title to ${MAX_TITLE} characters; put the detail in the text.`, 400, 'title_long');
	const title = cleanLine(raw, MAX_TITLE);
	if (title.length < 3) throw new DspError('Give your suggestion a short title (3 to 60 characters).', 400, 'title_short');
	const body = cleanText(input.text, MAX_BODY);
	return { title, key: title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(), body: body || null };
}

export interface PollOption { key: string; label: string }
export function parseOptions(json: string): PollOption[] {
	try {
		const v = JSON.parse(json);
		if (Array.isArray(v)) return v.filter((o) => o && typeof o.key === 'string' && typeof o.label === 'string');
	} catch {}
	return [];
}

export interface VoteRow { choice: string; role: Role }
export type Tally = Record<Role, Record<string, number>> & { total: Record<Role, number> };

/** Counts per choice, split by owners and viewers. */
export function tally(votes: VoteRow[]): Tally {
	const t: Tally = { owner: {}, viewer: {}, total: { owner: 0, viewer: 0 } };
	for (const v of votes) {
		const r: Role = v.role === 'owner' ? 'owner' : 'viewer';
		t[r][v.choice] = (t[r][v.choice] ?? 0) + 1;
		t.total[r]++;
	}
	return t;
}

/** A ranking vote is stored in the same choice column as its items in order, comma-separated: 'o:a,s:b,o:c'. */
export const MAX_RANKED = 30;
export function splitRanking(choice: string): string[] {
	return String(choice ?? '').split(',').filter((c) => /^[os]:[a-z0-9-]+$/i.test(c));
}

/** Checks a ranking: a list of distinct 'o:key' or 's:id' items, best first, each one the caller says exists. */
export function checkRanking(list: unknown, exists: (item: string) => boolean): string[] {
	if (!Array.isArray(list) || !list.length) throw new DspError('Put at least one reason in your order.');
	if (list.length > MAX_RANKED) throw new DspError('Too many items in that order.');
	const out = list.map(String);
	if (new Set(out).size !== out.length) throw new DspError('Each reason can only appear once in your order.');
	for (const c of out) if (!/^[os]:[a-z0-9-]+$/i.test(c) || !exists(c)) throw new DspError('That order includes a reason that is not on the list.');
	return out;
}

export type RankTally = Record<Role, Record<string, { points: number; first: number; ranked: number }>> & { total: Record<Role, number> };

/** Borda points per item, split by owners and viewers: in a voter's order of n items, the first gets n points,
 * the last 1, unranked items 0. Also how many put each item first, and how many ranked it at all. */
export function rankTally(votes: VoteRow[]): RankTally {
	const t: RankTally = { owner: {}, viewer: {}, total: { owner: 0, viewer: 0 } };
	for (const v of votes) {
		const r: Role = v.role === 'owner' ? 'owner' : 'viewer';
		const list = splitRanking(v.choice);
		if (!list.length) continue;
		list.forEach((c, i) => {
			const e = (t[r][c] ??= { points: 0, first: 0, ranked: 0 });
			e.points += list.length - i;
			e.ranked++;
			if (i === 0) e.first++;
		});
		t.total[r]++;
	}
	return t;
}

/** The stored items of one author's document: an object with an items list, size-checked. */
export function checkDoc(body: unknown): string {
	if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray((body as { items?: unknown }).items)) throw new DspError('Expected {items: [...]}.');
	const s = JSON.stringify({ items: (body as { items: unknown[] }).items });
	if (new TextEncoder().encode(s).length > MAX_DOC_BYTES) throw new DspError('Too much saved: delete some old views, notes or stories first.', 413, 'quota_exceeded');
	return s;
}

/** Plain text from a Discourse post's cooked HTML: paragraphs kept as blank lines, no markup at all. */
export function cookedToText(html: string): string {
	const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };
	return String(html ?? '')
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
		// Discourse's picture boxes: the file name and size under a picture are not part of the post.
		.replace(/<div class="meta">[\s\S]*?<\/div>/gi, '')
		.replace(/<img[^>]*class="emoji[^"]*"[^>]*\balt="([^"]*)"[^>]*>/gi, '$1')
		.replace(/<img[^>]*>/gi, '[picture]')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(p|div|li|blockquote|h[1-6]|pre|tr|aside)>/gi, '\n\n')
		.replace(/<li[^>]*>/gi, '- ')
		.replace(/<[^>]+>/g, '')
		.replace(/&(#x?[0-9a-f]+|[a-z0-9]+);/gi, (m, e: string) => {
			if (ENT[e.toLowerCase()]) return ENT[e.toLowerCase()];
			if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 31 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
			return m;
		})
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

export interface ForumPost { n: number; user: string; name: string; at: string; text: string; url: string }

/** A Discourse topic (GET /t/<id>.json) as attributed plain-text posts, oldest first; null if it does not look right. */
export function parseTopic(data: unknown, base: string): { id: number; title: string; url: string; posts: ForumPost[]; more: number } | null {
	const d = data as { id?: unknown; title?: unknown; slug?: unknown; posts_count?: unknown; post_stream?: { posts?: unknown[] } };
	if (!d || typeof d !== 'object' || !Number.isInteger(d.id) || typeof d.title !== 'string' || !Array.isArray(d.post_stream?.posts)) return null;
	const slug = typeof d.slug === 'string' && /^[a-z0-9-]+$/.test(d.slug) ? d.slug : 'topic';
	const url = `${base}/t/${slug}/${d.id}`;
	const posts: ForumPost[] = [];
	for (const p of d.post_stream!.posts as Record<string, unknown>[]) {
		if (!p || typeof p !== 'object' || p.hidden === true || p.deleted_at || p.post_type !== undefined && p.post_type !== 1) continue;
		const n = Number(p.post_number);
		const user = typeof p.username === 'string' ? p.username.slice(0, 60) : '';
		if (!Number.isInteger(n) || !user) continue;
		posts.push({
			n, user,
			name: typeof p.name === 'string' ? p.name.slice(0, 80) : '',
			at: typeof p.created_at === 'string' && !Number.isNaN(Date.parse(p.created_at)) ? p.created_at : '',
			text: cookedToText(String(p.cooked ?? '')).slice(0, 4000),
			url: `${url}/${n}`,
		});
	}
	const count = Number.isInteger(d.posts_count) ? Number(d.posts_count) : posts.length;
	return { id: d.id as number, title: d.title.slice(0, 200), url, posts, more: Math.max(0, count - posts.length) };
}

/** "166", "https://forum.amybo.org/t/some-title/166", ".../166/3" → 166. */
export function topicId(v: unknown): number | null {
	if (v === null || v === undefined || v === '') return null;
	const s = String(v).trim();
	const m = /^\d+$/.test(s) ? [s, s] : /^https:\/\/forum\.amybo\.org\/t\/(?:[a-z0-9-]+\/)?(\d+)(?:\/\d+)?\/?$/.exec(s);
	const n = m ? Number(m[1]) : NaN;
	if (!Number.isInteger(n) || n <= 0) throw new DspError('Give a forum.amybo.org thread link or number.');
	return n;
}
