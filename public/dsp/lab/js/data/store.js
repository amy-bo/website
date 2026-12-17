// Saving reports and media. One interface, two adapters: `local` (key-value store in the browser) and `api` (server docs and media).

import { cleanName, normaliseReport } from '../core/report.js';
import { openIdbKv } from './source.js';

/** A report's provenance ({ author, key, name, by }) as read, checked; null when absent or malformed. */
export function cleanForkedFrom(f) {
	if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
	if (typeof f.author !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(f.author) || typeof f.key !== 'string' || !f.key || f.key.length > 24) return null;
	return { author: f.author, key: f.key, name: capStr(f.name, 24) || f.key, by: capStr(f.by, 40) };
}

/** Make an Error with a machine-readable code. */
function fail(message, code) {
	const e = new Error(message);
	e.code = code;
	return e;
}

/** Stored media file names: u-<person id>-<random>[-t].<ext>. */
export const MEDIA_FILE = /^u-u[a-z0-9]{1,20}-[a-z0-9]{6,12}(-t)?\.[a-z0-9]{3,4}$/;
const THUMB_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const TIME_SRC = ['exif', 'exif-local', 'video', 'name', 'file', 'manual'];
const MEDIA_FIELDS = ['id', 'runId', 'kind', 'file', 'thumbFile', 'thumb', 'name', 'atMs', 'timeSrc', 'shiftS', 'durS', 'caption', 'w', 'h', 'batch'];

/** A string capped to `n` characters ('' when not a string). */
function capStr(x, n) {
	return typeof x === 'string' ? x.slice(0, n) : '';
}

/** A finite number, else `d`. */
function finite(x, d) {
	return typeof x === 'number' && Number.isFinite(x) ? x : d;
}

/**
 * A media item read from the server, checked: file names of the stored form, thumbnails only as small image data
 * URLs, finite numbers, capped strings. Returns null when it cannot be shown.
 */
export function cleanMedia(m) {
	if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
	if (typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(m.id)) return null;
	if (typeof m.runId !== 'string' || !m.runId || m.runId.length > 160) return null;
	if (typeof m.file !== 'string' || !MEDIA_FILE.test(m.file) || /-t\.[a-z0-9]+$/.test(m.file)) return null;
	const atMs = finite(m.atMs, NaN);
	if (!Number.isFinite(atMs)) return null;
	const thumbFile = typeof m.thumbFile === 'string' && MEDIA_FILE.test(m.thumbFile) && /-t\.[a-z0-9]+$/.test(m.thumbFile) ? m.thumbFile : null;
	const thumb = typeof m.thumb === 'string' && m.thumb.length <= 16000 && THUMB_URL.test(m.thumb) ? m.thumb : null;
	const durS = finite(m.durS, null);
	return {
		id: m.id, runId: m.runId, kind: m.kind === 'video' ? 'video' : 'image', file: m.file, thumbFile, thumb,
		name: capStr(m.name, 120), atMs, timeSrc: TIME_SRC.includes(m.timeSrc) ? m.timeSrc : 'file',
		shiftS: finite(m.shiftS, 0), durS: durS !== null && durS >= 0 ? durS : null, caption: capStr(m.caption, 500),
		w: finite(m.w, 0), h: finite(m.h, 0), batch: capStr(m.batch, 40) || null, by: capStr(m.by, 40),
	};
}

/** Only the fields the server keeps (the page's own extras such as `mine` stay out of the stored list). */
function pickMedia(m) {
	const out = {};
	for (const k of MEDIA_FIELDS) if (m[k] !== undefined) out[k] = m[k];
	if (out.thumb && (out.thumb.length > 16000 || !THUMB_URL.test(out.thumb))) out.thumb = null;
	return out;
}

/** A Blob from a base64 image data URL, or null. */
function dataUrlBlob(url) {
	const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(url || ''));
	if (!m) return null;
	try {
		const bin = atob(m[2]);
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		return new Blob([bytes], { type: m[1] });
	} catch {
		return null;
	}
}

/** Return `n` random base36 characters. */
function randomBase36(n) {
	let s = '';
	while (s.length < n) s += Math.floor(Math.random() * 36).toString(36);
	return s;
}

const EXTS = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'mp4', 'webm', 'mov'];
const TYPE_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heic', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };

/** A file extension the server accepts for a media item: from the blob type, else the name, else by kind. */
function extOf(media, blob) {
	const t = TYPE_EXT[((blob && blob.type) || '').split(';')[0].trim().toLowerCase()];
	if (t) return t;
	const fromName = /\.([A-Za-z0-9]{1,5})$/.exec(media.name || '');
	const n = fromName ? fromName[1].toLowerCase() : '';
	if (EXTS.includes(n)) return n === 'jpeg' ? 'jpg' : n;
	return media.kind === 'video' ? 'mp4' : 'jpg';
}

/**
 * Create a store; `mode` is 'local' or 'api', `me` is { id, name } (needed for api writes). api: `apiBase` serves
 * docs/<coll> and media/<file>; `nameUrl` takes POST { name }; `onNeedName()` -> Promise<name | null> is asked when a
 * write fails because the person has no public name yet (the write is then tried once more).
 */
export function createStore({ mode = 'local', apiBase = '/api/dsp/', nameUrl = '/api/dsp/name', me = null, onNeedName = null, kv, fetchImpl, createObjectURL, revokeObjectURL, now = Date.now } = {}) {
	if (mode !== 'local' && mode !== 'api') throw new Error('Unknown store mode');
	const base = apiBase.endsWith('/') ? apiBase : apiBase + '/';
	const byNameOf = () => (me && (me.name || me.id)) || 'You';
	const urls = new Map();
	let localKv = kv || null;
	const getKv = () => localKv || (localKv = openIdbKv('dsp-lab'));
	const makeUrl = (blob) => (createObjectURL || ((b) => URL.createObjectURL(b)))(blob);
	const dropUrl = (u) => (revokeObjectURL || ((x) => globalThis.URL && URL.revokeObjectURL(x)))(u);

	/** Call the server and return parsed JSON; HTTP and network failures become Errors with .code. */
	const call = async (path, { method = 'GET', body, type, absolute = false } = {}) => {
		const init = { method, credentials: 'same-origin' };
		if (body !== undefined) {
			init.body = body;
			if (type) init.headers = { 'Content-Type': type };
		}
		let res;
		try {
			res = await (fetchImpl || globalThis.fetch)(absolute ? path : base + path, init);
		} catch {
			throw fail('Could not reach the server', 'network');
		}
		let data = null;
		try {
			data = await res.json();
		} catch {
			data = null;
		}
		if (!res.ok || (data && data.ok === false)) {
			const code = (data && data.code) || (res.status === 401 ? 'sign_in' : res.status === 403 ? 'forbidden' : 'http_' + res.status);
			throw fail((data && data.error) || `Request failed (${res.status})`, code);
		}
		return data || {};
	};

	/** Read every author's items of a collection: [{ id, items }]. */
	const readDocs = async (coll) => {
		const data = await call(`docs/${coll}`);
		return (Array.isArray(data.docs) ? data.docs : []).filter((d) => d && (typeof d.id === 'string' || typeof d.id === 'number')).map((d) => ({
			id: String(d.id).slice(0, 40),
			items: d.data && Array.isArray(d.data.items) ? d.data.items.slice(0, 1000) : [],
		}));
	};

	/** Require a signed-in person for writes. */
	const needMe = () => {
		if (!me || !me.id) throw fail('Sign in to save', 'sign_in');
		return me.id;
	};

	/** Resolve a name or key to its lower-case key. */
	const keyOf = (nameKey) => {
		const c = cleanName(String(nameKey || ''));
		return c ? c.key : String(nameKey || '').trim().toLowerCase();
	};

	/** Make and remember an object URL for a stored blob. */
	const ensureUrl = async (id) => {
		if (urls.has(id)) return;
		const blob = await getKv().get('blob:' + id);
		if (blob) urls.set(id, makeUrl(blob));
	};

	const newMediaId = () => 'm' + randomBase36(8);

	/** As the server's forkName (src/dsp/lab-core.ts): "<name> copy", "<name> copy 2"... within 24 characters. */
	const forkNameOf = (name, taken) => {
		for (let n = 1; n < 1000; n++) {
			const tail = n === 1 ? ' copy' : ` copy ${n}`;
			let stem = String(name).trim();
			if (stem.length + tail.length > 24) {
				const cut = stem.slice(0, 24 - tail.length);
				const sp = cut.lastIndexOf(' ');
				stem = (sp >= 2 ? cut.slice(0, sp) : cut).trim();
			}
			const c = cleanName(stem + tail);
			if (c && !taken.has(c.key)) return c;
		}
		throw fail('Too many copies of that report already', 'name_taken');
	};
	const forkTitleOf = (title, name) => `${String(title || name).slice(0, 113).trim()} (copy)`;

	const local = {
		async listReports() {
			const k = getKv();
			const out = [];
			for (const key of await k.keys()) {
				if (typeof key !== 'string' || !key.startsWith('report:')) continue;
				const it = await k.get(key);
				if (it) out.push({ name: it.name, key: it.key, title: it.title, updatedAt: it.updatedAt, by: it.by || byNameOf(), mine: true, author: 'local' });
			}
			return out.sort((a, b) => b.updatedAt - a.updatedAt);
		},
		async getReport(nameKey) {
			const k = getKv();
			const it = await k.get('report:' + keyOf(nameKey));
			if (!it) return null;
			const from = cleanForkedFrom(it.forkedFrom);
			if (from) from.live = !!(await k.get('report:' + from.key));
			return { name: it.name, key: it.key, report: normaliseReport(it.report), by: it.by || byNameOf(), mine: true, author: 'local', forkedFrom: from, updatedAt: it.updatedAt };
		},
		async saveReport(name, report) {
			const c = cleanName(name);
			if (!c) throw fail('Use 2 to 24 letters, digits, spaces, hyphens or underscores', 'bad_name');
			const r = normaliseReport(report);
			const k = getKv();
			const prev = await k.get('report:' + c.key);
			const from = prev && cleanForkedFrom(prev.forkedFrom);
			await k.set('report:' + c.key, { name: c.name, key: c.key, title: r.title, report: r, updatedAt: now(), by: byNameOf(), ...(from ? { forkedFrom: from } : {}) });
			return c;
		},
		async forkReport(author, nameKey) {
			const k = getKv();
			const src = await k.get('report:' + keyOf(nameKey));
			if (!src) throw fail('That report no longer exists', 'not_found');
			const taken = new Set((await k.keys()).filter((x) => typeof x === 'string' && x.startsWith('report:')).map((x) => x.slice(7)));
			const c = forkNameOf(src.name, taken);
			const forkedFrom = { author: 'local', key: src.key, name: src.name, by: src.by || byNameOf() };
			const r = normaliseReport(src.report);
			const title = forkTitleOf(r.title, src.name);
			await k.set('report:' + c.key, { name: c.name, key: c.key, title, report: { ...r, title }, updatedAt: now(), by: byNameOf(), forkedFrom });
			return { ...c, forkedFrom };
		},
		async deleteReport(nameKey) {
			await getKv().del('report:' + keyOf(nameKey));
		},
		async listMedia(runIds) {
			const k = getKv();
			const want = new Set(runIds || []);
			const out = [];
			for (const key of await k.keys()) {
				if (typeof key !== 'string' || !key.startsWith('media:')) continue;
				const m = await k.get(key);
				if (m && want.has(m.runId)) {
					await ensureUrl(m.id);
					out.push(m);
				}
			}
			return out;
		},
		async addMedia(media, blob) {
			const id = media.id || newMediaId();
			const item = { ...media, id, file: media.file || id, by: media.by || byNameOf() };
			const k = getKv();
			await k.set('blob:' + id, blob);
			await k.set('media:' + id, item);
			await ensureUrl(id);
			return item;
		},
		async patchMedia(id, patch) {
			const k = getKv();
			const cur = await k.get('media:' + id);
			if (!cur) throw fail('That media item no longer exists', 'not_found');
			const item = { ...cur, ...patch, id: cur.id, file: cur.file, by: cur.by };
			await k.set('media:' + id, item);
			return item;
		},
		async removeMedia(id) {
			const k = getKv();
			await k.del('media:' + id);
			await k.del('blob:' + id);
			if (urls.has(id)) {
				dropUrl(urls.get(id));
				urls.delete(id);
			}
		},
		mediaUrl(media) {
			return urls.get(media.id) || '';
		},
	};

	// ---------- api adapter ----------
	// Other people's documents are data from strangers: every item is checked on read and bad ones are dropped.

	/** Run writes to one collection one after another, so two quick edits cannot interleave read-modify-write. */
	const queues = new Map();
	const serial = (coll, fn) => {
		const prev = queues.get(coll) || Promise.resolve();
		const next = prev.catch(() => {}).then(fn);
		queues.set(coll, next.catch(() => {}));
		return next;
	};

	/** Retry `fn` once after the person has chosen a public name (when a write fails with 'need_name'). */
	const withName = async (fn) => {
		try {
			return await fn();
		} catch (e) {
			if (!e || e.code !== 'need_name' || !onNeedName) throw e;
			const name = await onNeedName();
			if (!name) throw e;
			if (me) me.name = name;
			return fn();
		}
	};

	const putMine = (coll, items) => call(`docs/${coll}/${encodeURIComponent(needMe())}`, { method: 'PUT', body: JSON.stringify({ items }), type: 'application/json' });

	/** Read-modify-write my own items of a collection (serialised per collection; need_name retried). */
	const editMineApi = (coll, fn) => serial(coll, () => withName(async () => {
		const id = needMe();
		const mine = (await readDocs(coll)).find((d) => d.id === id);
		const items = fn(mine ? mine.items.slice() : []);
		await putMine(coll, items);
		return items;
	}));

	/** Docs sorted by author id, mine first. */
	const ordered = (docs) => docs.slice().sort((p, q) => {
		const pm = !!me && p.id === me.id;
		const qm = !!me && q.id === me.id;
		return pm !== qm ? (pm ? -1 : 1) : p.id < q.id ? -1 : p.id > q.id ? 1 : 0;
	});

	/** A checked report list item, or null. */
	const cleanReportItem = (it) => {
		if (!it || typeof it !== 'object' || !it.report || typeof it.report !== 'object') return null;
		const c = cleanName(typeof it.name === 'string' ? it.name : '');
		if (!c || (typeof it.key === 'string' && it.key !== c.key)) return null;
		return { name: c.name, key: c.key, title: capStr(it.title, 120), report: it.report, updatedAt: finite(it.updatedAt, 0), by: capStr(it.by, 40), forkedFrom: cleanForkedFrom(it.forkedFrom), noPull: it.noPull === true };
	};
	const runIdsOf = (report) => (Array.isArray(report && report.runs) ? report.runs.map((r) => (r && typeof r.id === 'string' ? r.id : '')).filter(Boolean) : []);

	const api = {
		async listReports() {
			const out = [];
			const seen = new Set();
			for (const d of ordered(await readDocs('reports'))) {
				const mine = !!me && d.id === me.id;
				for (const raw of d.items) {
					const it = cleanReportItem(raw);
					if (!it || seen.has(`${d.id}|${it.key}`)) continue;
					seen.add(`${d.id}|${it.key}`);
					out.push({ name: it.name, key: it.key, title: it.title, updatedAt: it.updatedAt, by: it.by || (mine ? byNameOf() : 'someone'), mine, author: d.id, runs: runIdsOf(it.report), noPull: it.noPull });
				}
			}
			return out.sort((a, b) => b.updatedAt - a.updatedAt);
		},
		async getReport(nameKey) {
			const key = keyOf(nameKey);
			// My own first, then the others by author id (the same answer every time).
			const docs = ordered(await readDocs('reports'));
			for (const d of docs) {
				const mine = !!me && d.id === me.id;
				const it = d.items.map(cleanReportItem).find((x) => x && x.key === key);
				if (!it) continue;
				// Whether the original still exists (same author, same name): the page links to it only then.
				const from = it.forkedFrom ? { ...it.forkedFrom, live: docs.some((o) => o.id === it.forkedFrom.author && o.items.some((x) => x && x.key === it.forkedFrom.key)) } : null;
				return { name: it.name, key: it.key, report: normaliseReport(it.report), by: it.by || (mine ? byNameOf() : 'someone'), mine, author: d.id, forkedFrom: from, updatedAt: it.updatedAt };
			}
			return null;
		},
		/** Copy a saved report (anyone's, my own too) into my reports; the server names it and records where it came from. */
		async forkReport(author, nameKey) {
			needMe();
			const body = JSON.stringify({ author: String(author || ''), key: keyOf(nameKey) });
			const res = await serial('reports', () => withName(() => call('fork', { method: 'POST', body, type: 'application/json' })));
			const c = cleanName(String(res.name || ''));
			if (!c) throw fail('Could not fork', 'bad_reply');
			return { ...c, forkedFrom: cleanForkedFrom(res.forkedFrom) };
		},
		async saveReport(name, report) {
			const c = cleanName(name);
			if (!c) throw fail('Use 2 to 24 letters, digits, spaces, hyphens or underscores', 'bad_name');
			const id = needMe();
			const r = normaliseReport(report);
			const docs = await readDocs('reports');
			if (docs.some((d) => d.id !== id && d.items.some((x) => x && x.key === c.key))) throw fail('That name is taken', 'name_taken');
			const item = { name: c.name, key: c.key, title: r.title, report: r, updatedAt: now(), by: byNameOf() };
			// Keeps "no pull" (and anything else the server keeps) from the copy it replaces.
			await editMineApi('reports', (items) => {
				const old = items.find((x) => x && x.key === c.key);
				return [...items.filter((x) => x && x.key !== c.key), old && old.noPull === true ? { ...item, noPull: true } : item];
			});
			return c;
		},
		/** Mark one of my reports "no pull" (the master report's owner cannot make it the master), or allow it again. */
		async setNoPull(nameKey, on) {
			const key = keyOf(nameKey);
			await editMineApi('reports', (items) => items.map((x) => (x && x.key === key ? { ...x, noPull: !!on } : x)));
		},
		/** The master report of each experiment: { [runId]: { author, key, owner, transferTo?, at } }. */
		async masters() {
			const d = await call('masters');
			return d && d.masters && typeof d.masters === 'object' ? d.masters : {};
		},
		/** Change a master: { op: 'set' | 'request' | 'accept' | 'decline' | 'cancel', run, author?, key?, to? }. */
		async masterChange(body) {
			const d = await call('masters', { method: 'POST', body: JSON.stringify(body), type: 'application/json' });
			return d && d.masters ? d.masters : {};
		},
		myId: () => (me ? me.id : null),
		async deleteReport(nameKey) {
			const key = keyOf(nameKey);
			await editMineApi('reports', (items) => items.filter((x) => x && x.key !== key));
		},
		async listMedia(runIds) {
			const want = new Set(runIds || []);
			const out = [];
			const ids = new Set();
			for (const d of ordered(await readDocs('media'))) {
				const mine = !!me && d.id === me.id;
				for (const raw of d.items) {
					const m = cleanMedia(raw);
					if (!m || !want.has(m.runId) || ids.has(m.id)) continue;
					ids.add(m.id);
					out.push({ ...m, by: m.by || (mine ? byNameOf() : 'someone'), mine });
				}
			}
			return out;
		},
		async addMedia(media, blob) {
			const uid = needMe();
			const id = media.id && /^[A-Za-z0-9_-]{1,40}$/.test(media.id) ? media.id : newMediaId();
			const rnd = randomBase36(8);
			const file = `u-${uid}-${rnd}.${extOf(media, blob)}`;
			await withName(() => call(`media/${encodeURIComponent(file)}`, { method: 'PUT', body: blob, type: (blob && blob.type) || 'application/octet-stream' }));
			// The thumbnail goes up as its own small file; the list then carries no data URL.
			let thumbFile = null;
			let thumb = null;
			const tb = media.thumb ? dataUrlBlob(media.thumb) : null;
			if (tb) {
				const tf = `u-${uid}-${rnd}-t.jpg`;
				try {
					await call(`media/${encodeURIComponent(tf)}`, { method: 'PUT', body: tb, type: tb.type });
					thumbFile = tf;
				} catch {
					thumb = media.thumb.length <= 16000 ? media.thumb : null;
				}
			}
			const item = pickMedia({ ...media, id, file, thumbFile, thumb });
			try {
				await editMineApi('media', (items) => [...items.filter((m) => m && m.id !== id), item]);
			} catch (e) {
				call(`media/${encodeURIComponent(file)}`, { method: 'DELETE' }).catch(() => {});
				if (thumbFile) call(`media/${encodeURIComponent(thumbFile)}`, { method: 'DELETE' }).catch(() => {});
				throw e;
			}
			return { ...item, by: (me && me.name) || byNameOf(), mine: true };
		},
		async patchMedia(id, patch) {
			let result = null;
			await editMineApi('media', (items) =>
				items.map((m) => {
					if (!m || m.id !== id) return m;
					result = pickMedia({ ...m, ...patch, id: m.id, file: m.file, thumbFile: m.thumbFile, thumb: m.thumb });
					return result;
				}));
			if (!result) throw fail('That media item is not yours or no longer exists', 'not_found');
			return { ...result, by: (me && me.name) || byNameOf(), mine: true };
		},
		async removeMedia(id) {
			let gone = null;
			await editMineApi('media', (items) => items.filter((m) => {
				if (m && m.id === id) {
					gone = m;
					return false;
				}
				return true;
			}));
			// The list no longer points at the files: remove them (failures leave only orphan bytes).
			for (const f of gone ? [gone.file, gone.thumbFile] : []) {
				if (typeof f === 'string' && MEDIA_FILE.test(f)) await call(`media/${encodeURIComponent(f)}`, { method: 'DELETE' }).catch(() => {});
			}
		},
		mediaUrl(media) {
			const f = media && media.file;
			return typeof f === 'string' && MEDIA_FILE.test(f) ? `${base}media/${encodeURIComponent(f)}` : '';
		},
		/** Choose the public name others will see; resolves to the stored name. */
		async setName(name) {
			const res = await call(nameUrl, { method: 'POST', body: JSON.stringify({ name }), type: 'application/json', absolute: true });
			const got = (res && typeof res.name === 'string' && res.name) || name;
			if (me) me.name = got;
			return got;
		},
	};

	return mode === 'api' ? api : local;
}
