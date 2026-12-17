// DSP Lab (amybo.org/DSP/reports): pure checks for saved reports and for photos and video placed by time. No database.
// See src/dsp/lab.ts.
import { checkName, cleanLine, cleanText, DspError } from './core';
/** The Lab's own collections, kept apart from views, notes, stories and write-ups (table dsp_lab_docs). */
export const LAB_COLLS = ['reports', 'media'] as const;
export type LabColl = (typeof LAB_COLLS)[number];
/** One person's reports, or their list of media items, as stored (D1 rows stay well under 2 MB). */
export const MAX_LAB_DOC_BYTES = 900_000;
export const MAX_REPORTS = 60;
export const MAX_MEDIA_ITEMS = 400;
/** One uploaded photo or clip, and everything one person may keep. */
export const MAX_MEDIA_BYTES = 95_000_000;
export const MAX_MEDIA_TOTAL_BYTES = 1_000_000_000;

/** The file name of a person's own upload: u-<their id>-<random>[-t].<ext> (-t: its thumbnail). */
export function ownMediaName(file: string, personId: string): boolean {
	const m = /^u-(u[a-z0-9]{1,20})-[a-z0-9]{6,12}(-t)?\.(jpg|jpeg|png|webp|heic|mp4|webm|mov)$/.exec(file);
	return !!m && m[1] === personId;
}

/** Where a forked report came from: the author's person id, the report's key and name then, and their public name. */
export interface LabForkedFrom { author: string; key: string; name: string; by: string }
export interface LabReportItem { name: string; key: string; title: string; report: unknown; updatedAt: number; by?: string; forkedFrom?: LabForkedFrom; noPull?: boolean }

/** A stored forkedFrom, checked; undefined when absent or malformed. */
export function cleanForkedFrom(v: unknown): LabForkedFrom | undefined {
	if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
	const f = v as Record<string, unknown>;
	const author = String(f.author ?? ''), key = String(f.key ?? '');
	if (!/^u[a-z0-9]{1,20}$/.test(author) || !key || key.length > 24) return undefined;
	return { author, key, name: cleanLine(f.name, 24) || key, by: cleanLine(f.by, 24) };
}

/** Each of my stored reports' provenance by key: kept across saves, since the page never sends it (nobody can forge one). */
export function forkedFromByKey(storedItems: unknown): Map<string, LabForkedFrom> {
	const out = new Map<string, LabForkedFrom>();
	if (!Array.isArray(storedItems)) return out;
	for (const it of storedItems) {
		const f = it && typeof it === 'object' ? cleanForkedFrom((it as Record<string, unknown>).forkedFrom) : undefined;
		if (f && typeof (it as Record<string, unknown>).key === 'string') out.set((it as Record<string, string>).key, f);
	}
	return out;
}

/**
 * The name of a fork: "<name> copy", else "<name> copy 2", "copy 3"... with the original name cut at a word so the
 * whole fits a report name (24 characters). taken: every report key in use, anyone's.
 */
export function forkName(name: string, taken: Set<string>): { name: string; key: string } {
	for (let n = 1; n < 1000; n++) {
		const tail = n === 1 ? ' copy' : ` copy ${n}`;
		let stem = String(name).trim();
		if (stem.length + tail.length > 24) {
			const cut = stem.slice(0, 24 - tail.length);
			const sp = cut.lastIndexOf(' ');
			stem = (sp >= 2 ? cut.slice(0, sp) : cut).trim();
		}
		const c = checkName(stem + tail);
		if (!taken.has(c.key)) return c;
	}
	throw new DspError('Too many copies of that report already.', 409, 'name_taken');
}

/** The title of a fork: the original's (or its name) with " (copy)", within 120 characters. */
export function forkTitle(title: string, name: string): string {
	return `${(title || name).slice(0, 113).trim()} (copy)`;
}

/**
 * Checks one person's saved reports before they are stored: each has a good name (as a public name: 2 to 24 letters,
 * digits, spaces, hyphens, underscores), used once, and not used by anyone else's report. Returns the cleaned list.
 * taken: the lower-case names of everyone else's reports. forkedFrom: the provenance to keep, by key (from what was
 * stored, never from the page).
 */
export function checkLabReports(items: unknown, taken: Set<string>, forkedFrom: Map<string, LabForkedFrom> = new Map()): LabReportItem[] {
	if (!Array.isArray(items)) throw new DspError('Expected {items: [...]}.');
	if (items.length > MAX_REPORTS) throw new DspError(`You can keep ${MAX_REPORTS} reports; delete an old one first.`, 413, 'quota_exceeded');
	const seen = new Set<string>();
	return items.map((raw) => {
		const it = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
		const { name, key } = checkName(it.name);
		if (seen.has(key)) throw new DspError(`You have two reports called "${name}"; give one another name.`, 409, 'name_taken');
		if (taken.has(key)) throw new DspError(`Someone else already has a report called "${name}"; choose another name.`, 409, 'name_taken');
		seen.add(key);
		if (!it.report || typeof it.report !== 'object' || Array.isArray(it.report)) throw new DspError('That report could not be read.');
		const at = Number(it.updatedAt);
		const from = forkedFrom.get(key);
		return { name, key, title: cleanLine(it.title, 120), report: it.report, updatedAt: Number.isFinite(at) ? at : 0, by: cleanLine(it.by, 24) || undefined, ...(from ? { forkedFrom: from } : {}), ...(it.noPull === true ? { noPull: true } : {}) };
	});
}

/**
 * Checks one person's list of photos and clips before it is stored: every item points at a file of their own, with a
 * capture time, a shift within ten years, and short text. Unknown fields are dropped. Returns the cleaned list.
 */
export function checkLabMedia(items: unknown, personId: string): Record<string, unknown>[] {
	if (!Array.isArray(items)) throw new DspError('Expected {items: [...]}.');
	if (items.length > MAX_MEDIA_ITEMS) throw new DspError(`You can keep ${MAX_MEDIA_ITEMS} photos and clips; delete some first.`, 413, 'quota_exceeded');
	const num = (v: unknown, lo: number, hi: number, d: number | null) => { const n = Number(v); return v !== null && v !== undefined && v !== '' && Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
	const ids = new Set<string>();
	return items.map((raw) => {
		const it = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
		const id = String(it.id ?? '');
		if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || ids.has(id)) throw new DspError('That list of photos and clips could not be read.');
		ids.add(id);
		const file = String(it.file ?? '');
		if (!ownMediaName(file, personId) || /-t\.[a-z0-9]+$/.test(file)) throw new DspError('A photo or clip in that list is not one of your uploads.', 403);
		const thumbFile = it.thumbFile ? String(it.thumbFile) : null;
		if (thumbFile && !(ownMediaName(thumbFile, personId) && /-t\.[a-z0-9]+$/.test(thumbFile))) throw new DspError('A thumbnail in that list is not one of your uploads.', 403);
		const runId = String(it.runId ?? '');
		if (!/^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}$/.test(runId)) throw new DspError('A photo or clip is not attached to an experiment.');
		const atMs = num(it.atMs, 0, 4.2e12, null);
		if (atMs === null) throw new DspError('A photo or clip has no time.');
		const src = String(it.timeSrc ?? '');
		return {
			id, runId, kind: it.kind === 'video' ? 'video' : 'image', file, thumbFile, name: cleanLine(it.name, 120),
			atMs, timeSrc: ['exif', 'exif-local', 'video', 'name', 'file', 'manual'].includes(src) ? src : 'file',
			shiftS: num(it.shiftS, -3.2e8, 3.2e8, 0), durS: num(it.durS, 0, 864000, null),
			caption: cleanText(it.caption, 500), w: num(it.w, 0, 100000, 0), h: num(it.h, 0, 100000, 0),
			batch: cleanLine(it.batch, 40) || null, by: cleanLine(it.by, 24),
			// A tiny inline thumbnail is allowed (the page prefers thumbFile); anything else is dropped.
			thumb: typeof it.thumb === 'string' && it.thumb.length <= 16000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(it.thumb) ? it.thumb : null,
		};
	});
}

/** The stored form of one person's list, size-checked. */
export function labDocJson(items: unknown[]): string {
	const s = JSON.stringify({ items });
	if (new TextEncoder().encode(s).length > MAX_LAB_DOC_BYTES) throw new DspError('Too much saved: delete some old reports or photos first.', 413, 'quota_exceeded');
	return s;
}

// ---------- master reports ----------
// Each experiment (run id 'mn01/glas26dec') may have one master report: the one that opens first for it. Its owner
// (at first whoever set the experiment up, dsp_experiments.admin_id) chooses it: their own, or anyone's report of that experiment
// ("pull"), unless its author marked it "no pull". The owner can ask someone to take ownership over; only that person
// can accept. Stored as one JSON object (R2 dsp/data/lab-masters.json): { [runId]: LabMaster }.

export interface LabMaster { author: string; key: string; owner: string; transferTo?: string; at: number }
export type LabMasters = Record<string, LabMaster>;
export type LabMasterOp = 'set' | 'request' | 'accept' | 'decline' | 'cancel';
const RUN_ID = /^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}$/;
const PERSON = /^u[a-z0-9]{1,20}$/;

/** A stored masters object, checked (bad entries dropped). */
export function cleanMasters(v: unknown): LabMasters {
	const out: LabMasters = {};
	if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
	for (const [run, m] of Object.entries(v as Record<string, unknown>).slice(0, 2000)) {
		if (!RUN_ID.test(run) || !m || typeof m !== 'object') continue;
		const x = m as Record<string, unknown>;
		const author = String(x.author ?? ''), key = String(x.key ?? ''), owner = String(x.owner ?? '');
		if (!PERSON.test(author) || !PERSON.test(owner) || !key || key.length > 24) continue;
		const to = String(x.transferTo ?? '');
		out[run] = { author, key, owner, at: Number.isFinite(Number(x.at)) ? Number(x.at) : 0, ...(PERSON.test(to) && to !== owner ? { transferTo: to } : {}) };
	}
	return out;
}

/** The run ids a saved report shows. */
export function reportRunIds(item: { report?: unknown } | undefined): string[] {
	const runs = item && item.report && typeof item.report === 'object' ? (item.report as { runs?: unknown }).runs : null;
	return Array.isArray(runs) ? runs.map((r) => (r && typeof r === 'object' ? String((r as { id?: unknown }).id ?? '') : '')).filter((id) => RUN_ID.test(id)) : [];
}

/**
 * Apply one change to the masters and return the new object (the input is not changed); throws DspError when not
 * allowed. find(author, key) gives a saved report (or undefined).
 */
export function masterChange(
	masters: LabMasters,
	act: { op: unknown; run: unknown; author?: unknown; key?: unknown; to?: unknown },
	me: { id: string; admin: boolean; setupBy?: string | null },
	find: (author: string, key: string) => LabReportItem | undefined,
	now: number,
): LabMasters {
	const run = String(act.run ?? '');
	if (!RUN_ID.test(run)) throw new DspError('Which experiment?');
	const cur = masters[run];
	const next = { ...masters };
	const isOwner = !!cur && cur.owner === me.id;
	switch (act.op as LabMasterOp) {
		case 'set': {
			// No master yet: whoever set the experiment up chooses the first one and owns it (organisers may stand in).
			if (cur ? !isOwner : !(me.admin || (!!me.setupBy && me.setupBy === me.id))) throw new DspError(cur ? 'Only the owner of the master report can change it.' : 'Whoever set up this experiment chooses its first master report.', 403, 'not_owner');
			const author = String(act.author ?? ''), key = String(act.key ?? '').trim().toLowerCase();
			const item = PERSON.test(author) ? find(author, key) : undefined;
			if (!item) throw new DspError('That report no longer exists.', 404, 'not_found');
			if (!reportRunIds(item).includes(run)) throw new DspError('That report does not show this experiment.', 409, 'wrong_run');
			if (author !== me.id && item.noPull) throw new DspError('Its author has marked that report "no pull".', 403, 'no_pull');
			next[run] = { author, key: item.key, owner: cur ? cur.owner : me.setupBy || me.id, at: now, ...(cur && cur.transferTo ? { transferTo: cur.transferTo } : {}) };
			return next;
		}
		case 'request': {
			if (!isOwner) throw new DspError('Only the owner of the master report can hand it over.', 403, 'not_owner');
			const to = String(act.to ?? '');
			if (!PERSON.test(to) || to === me.id) throw new DspError('Hand it to whom?');
			next[run] = { ...cur, transferTo: to };
			return next;
		}
		case 'accept': {
			if (!cur || cur.transferTo !== me.id) throw new DspError('Nobody has asked you to take this over.', 403, 'not_asked');
			const { transferTo: _t, ...rest } = cur;
			next[run] = { ...rest, owner: me.id, at: now };
			return next;
		}
		case 'decline':
		case 'cancel': {
			if (!cur || !cur.transferTo || (act.op === 'decline' ? cur.transferTo !== me.id : !isOwner)) throw new DspError('There is no hand-over to stop.', 403, 'not_asked');
			const { transferTo: _t, ...rest } = cur;
			next[run] = rest;
			return next;
		}
		default:
			throw new DspError('Unknown change.');
	}
}
