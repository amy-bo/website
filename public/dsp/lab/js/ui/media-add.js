// Photos and video: shared helpers (placing items on the aligned x axis, labels, icons, saving changes with undo) and
// adding files: probe the capture time, pick the run, downscale photos, make thumbnails, store, then say where they went.
// Also loads the media of the report's runs, and accepts files dropped anywhere on the page while a report is open.

import { readCaptureTime, sliceForProbe, effectiveMs, latestAtOrBefore, formatShift } from '../core/media-time.js';
import { h, clear, icon, iconButton, toast } from './widgets.js';

export const MAX_VIDEO_BYTES = 95 * 1024 * 1024;
const MAX_SIDE = 2560;
const THUMB_SIDE = 96;
const THUMB_BYTES = 12 * 1024;
const VIDEO_EXT = /\.(mp4|m4v|mov|webm|3gp|avi|mkv)$/i;
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|heic|heif|avif|tiff?|bmp)$/i;

// ---------- icons (stroked, 24 x 24, constant strings only) ----------

const PATHS = {
	pin: 'M9 4h6l-1 6 4 3v2H6v-2l4-3-1-6zM12 15v6',
	hide: 'M3 3l18 18M10.6 6.2A9.8 9.8 0 0 1 12 6c5 0 9 6 9 6a17 17 0 0 1-3 3.5M6.5 7.6C4.3 9.2 3 12 3 12s4 6 9 6c1.4 0 2.7-.4 3.9-1M9.9 9.9a3 3 0 0 0 4.2 4.2',
	expand: 'M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7',
	play: 'M7 5l12 7-12 7z',
	pause: 'M8 5v14M16 5v14',
	prev: 'M15 5l-7 7 7 7',
	next: 'M9 5l7 7-7 7',
	clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
	dock: 'M4 5h16v14H4zM14 5v14',
	photo: 'M4 6h16v13H4zM4 16l4-4 4 4 3-3 5 5M15 10h.01',
	video: 'M4 6h11v12H4zM15 10l5-3v10l-5-3',
	target: 'M12 3v4M12 17v4M3 12h4M17 12h4M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
	upload: 'M12 16V4M7 9l5-5 5 5M5 20h14',
};

/** A decorative stroked icon from this slice's own set (falls back to the shared set). */
export function micon(name, size = 18) {
	if (!PATHS[name]) return icon(name, size);
	const svg = h('svg:svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', focusable: 'false', class: 'icon' });
	const filled = name === 'play';
	svg.append(h('svg:path', { d: PATHS[name], fill: filled ? 'currentColor' : 'none', stroke: 'currentColor', 'stroke-width': name === 'pause' ? 2.5 : 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
	return svg;
}

/** An icon button using this slice's icons. */
export function mbutton(name, text, onclick, { label = false, cls = '' } = {}) {
	const b = iconButton('more', text, onclick, { label, cls });
	b.replaceChild(micon(name), b.firstChild);
	return b;
}

// ---------- placing and describing ----------

/** Aligned x (seconds) of a media item on the report's axis, or null when its run is not loaded. */
export function mediaX(ctx, m) {
	const run = ctx.run(m.runId);
	const off = ctx.offsetS(m.runId);
	if (!run || off === null || off === undefined) return null;
	return (effectiveMs(m) - run.t0Ms) / 1000 + off;
}

/** Epoch ms on a run's own clock for an aligned x, or null. */
export function msAtX(ctx, runId, xS) {
	const run = ctx.run(runId);
	const off = ctx.offsetS(runId);
	if (!run || off === null || off === undefined || !Number.isFinite(xS)) return null;
	return run.t0Ms + (xS - off) * 1000;
}

/** May this person add photos and video? (On the server: the organisers and the class.) */
export function canAdd(ctx) {
	return ctx.mode !== 'api' || !!(ctx.me && ctx.me.canUpload);
}

/** True when the item's time is outside its own run's span (a wrong camera clock, or not part of any run). */
export function notPlaced(ctx, m) {
	const run = m && ctx.run(m.runId);
	if (!run) return false;
	const t = (effectiveMs(m) - run.t0Ms) / 1000;
	const end = t + (m.kind === 'video' && m.durS > 0 ? m.durS : 0);
	return end < 0 || t > (run.endS || 0);
}

/** Effective time (ms) that puts an item inside a run: its own time clamped to the run's span. */
export function clampIntoRun(ctx, m, runId) {
	const run = ctx.run(runId);
	const ms = effectiveMs(m);
	if (!run) return ms;
	return Math.min(run.t0Ms + (run.endS || 0) * 1000, Math.max(run.t0Ms, ms));
}

/** May this person move, caption or delete this item? Only their own (other people's are read-only). */
export function canEdit(ctx, m) {
	return !!m && (ctx.mode !== 'api' || m.mine === true);
}

/** Thumbnail URL: a stored thumbnail file when the server made one, else the inline data URL. */
export function thumbSrc(ctx, m) {
	if (m.thumbFile) {
		try {
			const u = ctx.store.mediaUrl({ file: m.thumbFile });
			if (u) return u;
		} catch {
			// Fall back to the inline thumbnail.
		}
	}
	return m.thumb || '';
}

/** 'Photo' or 'Video'. */
export function kindWord(m) {
	return m.kind === 'video' ? 'Video' : 'Photo';
}

/** '1.0 h after start' (or 'before start') on the run's own clock. */
export function sinceStart(ctx, m) {
	const run = ctx.run(m.runId);
	if (!run) return '';
	const hrs = (effectiveMs(m) - run.t0Ms) / 3600000;
	const a = Math.abs(hrs);
	const t = a < 1 / 60 ? 'at the start' : `${a < 1 ? Math.round(a * 60) + ' min' : (a < 100 ? a.toFixed(1) : Math.round(a)) + ' h'} ${hrs < 0 ? 'before' : 'after'} start`;
	return t;
}

/** Clip length as '0:42' or '1:02:05'. */
export function clipLength(s) {
	if (!(s >= 0)) return '';
	s = Math.round(s);
	const p = (n) => String(n).padStart(2, '0');
	const hh = Math.floor(s / 3600), mm = Math.floor(s % 3600 / 60), ss = s % 60;
	return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${mm}:${p(ss)}`;
}

/** Accessible name: 'Photo, 4 Dec 14:32, 1.0 h after start, GLAS26DEC'. */
export function describe(ctx, m) {
	const parts = [kindWord(m), ctx.fmt.clock(effectiveMs(m)), sinceStart(ctx, m), ctx.nameOf(m.runId)];
	if (m.kind === 'video' && m.durS > 0) parts.splice(1, 0, clipLength(m.durS) + ' long');
	if (notPlaced(ctx, m)) parts.push('not placed: its time matches no run');
	if (m.caption) parts.push(m.caption);
	return parts.filter(Boolean).join(', ');
}

/** Where the capture time came from, in a few words. */
export function sourceWords(m) {
	return {
		exif: 'From the camera',
		'exif-local': 'From the camera; no time zone in the file, so check it against the chart',
		video: 'From the video file',
		name: 'From the file name',
		file: 'From the file date; may be wrong',
		manual: 'Set by hand',
	}[m.timeSrc] || 'Unknown source';
}

/** Media of the report's loaded runs, in time order. visibleOnly: only runs not hidden. */
export function reportMedia(ctx, { visibleOnly = false } = {}) {
	const ids = new Set((visibleOnly ? ctx.visibleRuns().map((r) => r.ref.id) : ctx.report().runs.filter((r) => ctx.run(r.id)).map((r) => r.id)));
	return ctx.media().filter((m) => ids.has(m.runId)).sort((a, b) => effectiveMs(a) - effectiveMs(b));
}

/** Tolerance for "the photo at the cursor": 2 % of the visible span, at least a minute (in ms). */
export function peekTolMs(ctx) {
	const [a, b] = ctx.view();
	return Math.max(60, (b - a) * 0.02) * 1000;
}

/**
 * The media item showing at aligned x: the latest at or before it within tolerance (a video whose span contains x wins),
 * over visible runs; the hovered run is preferred on ties. Returns { m, ms, d (ms before x) } or null.
 */
export function pickAt(ctx, x, tolMs = peekTolMs(ctx)) {
	if (!Number.isFinite(x)) return null;
	let best = null;
	const hover = ctx.hoverRun();
	for (const r of ctx.visibleRuns()) {
		const items = ctx.media().filter((m) => m.runId === r.ref.id);
		if (!items.length) continue;
		const ms = r.run.t0Ms + (x - r.offsetS) * 1000;
		const m = latestAtOrBefore(items, ms, tolMs);
		if (!m) continue;
		const end = effectiveMs(m) + (m.durS > 0 ? m.durS * 1000 : 0);
		const d = ms <= end ? 0 : ms - end;
		const score = d - (r.ref.id === hover ? 0.5 : 0);
		if (!best || score < best.score) best = { m, ms, d, score };
	}
	return best;
}

// ---------- saving changes ----------

// Store writes run one at a time (the api adapter does read-modify-write), merging repeated patches of one item.
const pending = new Map();
let flushing = null;

function queueWrite(ctx, id, patch) {
	pending.set(id, { ...(pending.get(id) || {}), ...patch });
	if (!flushing) flushing = flush(ctx).finally(() => { flushing = null; });
	return flushing;
}

async function flush(ctx) {
	let failed = false;
	while (pending.size) {
		const [id, patch] = pending.entries().next().value;
		pending.delete(id);
		try {
			await ctx.store.patchMedia(id, patch);
		} catch (e) {
			console.warn('Media change not saved', e);
			failed = true;
		}
	}
	if (failed) toast('A change to a photo could not be saved');
}

/**
 * Change several items at once: patches is Map<id, patch>. The page updates at once; the store follows in order.
 * undoText shows a toast with Undo (restores the previous values). Returns the previous values (Map<id, patch>).
 */
export function changeMedia(ctx, patches, { undoText = '' } = {}) {
	const before = new Map();
	const list = ctx.media().map((m) => {
		const p = patches.get(m.id);
		if (!p || !canEdit(ctx, m)) return m;
		const old = {};
		for (const k of Object.keys(p)) old[k] = m[k];
		before.set(m.id, old);
		return { ...m, ...p };
	});
	if (!before.size) return before;
	ctx.setMedia(list);
	for (const [id, p] of patches) if (before.has(id)) queueWrite(ctx, id, p);
	if (undoText) toast(undoText, { actions: [{ label: 'Undo', onClick: () => changeMedia(ctx, before) }] });
	return before;
}

/** Shift every item in `items` by deltaS seconds (rounded to whole seconds). */
export function shiftItems(ctx, items, deltaS, opts = {}) {
	items = items.filter((m) => canEdit(ctx, m));
	const d = Math.round(deltaS);
	if (!d || !items.length) return new Map();
	const patches = new Map(items.map((m) => [m.id, { shiftS: Math.round((m.shiftS || 0) + d) }]));
	const what = items.length === 1 ? kindWord(items[0]) : `${items.length} items`;
	return changeMedia(ctx, patches, { undoText: opts.toast ? `${what} moved ${formatShift(d)}` : '' });
}

/** Delete an item, with an Undo toast that puts it back (bytes kept in memory until the toast goes). */
export async function deleteMedia(ctx, m) {
	if (!canEdit(ctx, m)) return;
	let blob = null;
	let thumb = m.thumb || null;
	try {
		const url = ctx.store.mediaUrl(m);
		if (url) blob = await (await fetch(url)).blob();
		// A thumbnail kept as its own file comes back as an inline one on Undo (re-uploaded with the bytes).
		if (!thumb && m.thumbFile) thumb = await blobDataUrl(await (await fetch(ctx.store.mediaUrl({ file: m.thumbFile }))).blob());
	} catch {
		// Undo then works without the bytes it could not keep.
	}
	ctx.setMedia(ctx.media().filter((x) => x.id !== m.id));
	try {
		await ctx.store.removeMedia(m.id);
	} catch (e) {
		console.warn(e);
		ctx.setMedia([...ctx.media(), m]);
		toast(`The ${kindWord(m).toLowerCase()} could not be deleted`);
		return;
	}
	const actions = blob ? [{
		label: 'Undo',
		onClick: async () => {
			try {
				const back = await ctx.store.addMedia({ ...m, thumb, thumbFile: null }, blob);
				ctx.setMedia([...ctx.media().filter((x) => x.id !== back.id), back]);
			} catch {
				toast('It could not be put back');
			}
		},
	}] : [];
	toast(`${kindWord(m)} deleted`, { actions, ms: 8000 });
}

/** A Blob as a data URL ('' on failure). */
function blobDataUrl(blob) {
	return new Promise((resolve) => {
		const fr = new FileReader();
		fr.onload = () => resolve(String(fr.result || ''));
		fr.onerror = () => resolve('');
		fr.readAsDataURL(blob);
	});
}

// ---------- loading ----------

let loadSeq = 0;
let loadedKey = '';

/** Load the media of the report's runs (when the set of runs changed, or always with force). */
export async function loadMedia(ctx, force = false) {
	const ids = [...new Set(ctx.report().runs.map((r) => r.id))].sort();
	const key = ids.join('|');
	if (!force && key === loadedKey) return;
	loadedKey = key;
	const seq = ++loadSeq;
	if (!ids.length) {
		ctx.setMedia([]);
		return;
	}
	try {
		const list = await ctx.store.listMedia(ids);
		if (seq === loadSeq) ctx.setMedia(list);
	} catch (e) {
		console.warn('Media could not be loaded', e);
	}
}

// ---------- adding ----------

function isVideoFile(f) {
	return (f.type || '').startsWith('video/') || (!f.type && VIDEO_EXT.test(f.name));
}

function isMediaFile(f) {
	return /^(image|video)\//.test(f.type || '') || VIDEO_EXT.test(f.name) || IMAGE_EXT.test(f.name);
}

function wait(target, ok, ms) {
	return new Promise((resolve, reject) => {
		const t = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, ms);
		const done = () => { cleanup(); resolve(); };
		const bad = () => { cleanup(); reject(new Error('error')); };
		function cleanup() {
			clearTimeout(t);
			target.removeEventListener(ok, done);
			target.removeEventListener('error', bad);
		}
		target.addEventListener(ok, done);
		target.addEventListener('error', bad);
	});
}

function canvasOf(w, hgt) {
	const c = document.createElement('canvas');
	c.width = Math.max(1, Math.round(w));
	c.height = Math.max(1, Math.round(hgt));
	return c;
}

function toBlob(canvas, type, q) {
	return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode'))), type, q));
}

/** A small JPEG data URL (<= 96 px side, <= 12 kB) of a drawable. */
function thumbOf(src, w, hgt) {
	const s = Math.min(1, THUMB_SIDE / Math.max(w, hgt));
	const c = canvasOf(w * s, hgt * s);
	const g = c.getContext('2d');
	g.fillStyle = '#ffffff';
	g.fillRect(0, 0, c.width, c.height);
	g.drawImage(src, 0, 0, c.width, c.height);
	for (const q of [0.78, 0.65, 0.5, 0.38, 0.25]) {
		const url = c.toDataURL('image/jpeg', q);
		if (url.length <= THUMB_BYTES) return url;
	}
	return null;
}

async function decodeImage(f) {
	if (typeof createImageBitmap === 'function') {
		try {
			return await createImageBitmap(f, { imageOrientation: 'from-image' });
		} catch {
			// Try an <img> (the browser applies EXIF orientation there too).
		}
	}
	const url = URL.createObjectURL(f);
	try {
		const img = new Image();
		img.decoding = 'async';
		img.src = url;
		await img.decode();
		return img;
	} catch {
		return null;
	} finally {
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
}

async function prepareImage(f, cap) {
	const bmp = await decodeImage(f);
	if (!bmp) return { blob: f, thumb: null, w: cap.w, h: cap.h, undecodable: true };
	const w = bmp.width || bmp.naturalWidth, hgt = bmp.height || bmp.naturalHeight;
	const s = Math.min(1, MAX_SIDE / Math.max(w, hgt));
	let blob = f;
	if (s < 1 || !/jpe?g/i.test(f.type || '')) {
		const c = canvasOf(w * s, hgt * s);
		const g = c.getContext('2d');
		g.fillStyle = '#ffffff';
		g.fillRect(0, 0, c.width, c.height);
		g.drawImage(bmp, 0, 0, c.width, c.height);
		blob = await toBlob(c, 'image/jpeg', 0.85);
	}
	const thumb = thumbOf(bmp, w, hgt);
	if (bmp.close) bmp.close();
	return { blob, thumb, w: Math.round(w * s), h: Math.round(hgt * s) };
}

async function prepareVideo(f, cap) {
	if (f.size > MAX_VIDEO_BYTES) {
		const e = new Error(`Over 95 MB (${Math.round(f.size / 1048576)} MB); trim or compress it first`);
		e.user = true;
		throw e;
	}
	const out = { blob: f, thumb: null, w: cap.w, h: cap.h, durS: cap.durS };
	const url = URL.createObjectURL(f);
	const v = document.createElement('video');
	v.muted = true;
	v.playsInline = true;
	v.preload = 'auto';
	v.src = url;
	try {
		await wait(v, 'loadeddata', 8000);
		if (!(out.durS > 0) && Number.isFinite(v.duration)) out.durS = v.duration;
		if (!out.w && v.videoWidth) { out.w = v.videoWidth; out.h = v.videoHeight; }
		const at = Math.min(0.5, (v.duration || 1) / 2);
		if (Math.abs(v.currentTime - at) > 0.01) {
			v.currentTime = at;
			await wait(v, 'seeked', 5000);
		}
		if (v.videoWidth) out.thumb = thumbOf(v, v.videoWidth, v.videoHeight);
	} catch {
		// The browser cannot play this file: keep it, placed by time, with a placeholder thumbnail.
	} finally {
		v.removeAttribute('src');
		v.load();
		URL.revokeObjectURL(url);
	}
	return out;
}

/** Read the capture time: two passes so a local wall time is read in the zone in force on that date. */
async function probe(f) {
	const ranges = sliceForProbe(f.size);
	const parts = await Promise.all(ranges.map(([a, b]) => f.slice(a, b).arrayBuffer()));
	const input = parts.length === 1 ? parts[0] : { head: parts[0], tail: parts[1], tailOffset: ranges[1][0] };
	const info = { name: f.name, lastModified: f.lastModified, type: f.type || (isVideoFile(f) ? 'video/mp4' : ''), size: f.size };
	const tzAt = (ms) => -new Date(Number.isFinite(ms) ? ms : Date.now()).getTimezoneOffset();
	let tz = tzAt(f.lastModified);
	let cap = readCaptureTime(input, info, { tzOffsetMin: tz });
	if (cap.ms !== null && (cap.src === 'exif-local' || cap.src === 'name') && tzAt(cap.ms) !== tz) {
		tz = tzAt(cap.ms);
		cap = readCaptureTime(input, info, { tzOffsetMin: tz });
	}
	return cap;
}

/** The run whose span holds ms (visible runs first), else the first visible run. Returns { runId, inside }. */
function chooseRun(ctx, ms) {
	const runs = ctx.visibleRuns();
	const all = [...runs, ...ctx.report().runs.filter((r) => !runs.some((v) => v.ref.id === r.id)).map((ref) => ({ ref, run: ctx.run(ref.id) })).filter((r) => r.run)];
	if (Number.isFinite(ms)) {
		const hit = all.find((r) => ms >= r.run.t0Ms && ms <= r.run.t0Ms + (r.run.endS || 0) * 1000);
		if (hit) return { runId: hit.ref.id, inside: true };
	}
	const first = runs[0] || all[0];
	return { runId: first ? first.ref.id : (ctx.report().runs[0] || {}).id, inside: false };
}

// Progress panel: one row per file, the last few visible, stacked above the toasts.
function progressPanel(n) {
	const head = h('div', { class: 'ma-head' });
	const list = h('ol', { class: 'ma-list' });
	const el = h('div', { class: 'ma-prog', role: 'status', 'aria-live': 'polite' }, head, list);
	document.body.append(el);
	let done = 0;
	const setHead = () => { head.textContent = done < n ? `Adding ${Math.min(done + 1, n)} of ${n}` : `Added ${n}`; };
	setHead();
	return {
		row(f) {
			const pic = h('span', { class: 'ma-pic' }, micon(isVideoFile(f) ? 'video' : 'photo', 16));
			const state = h('span', { class: 'ma-state' }, 'Reading time');
			const li = h('li', { class: 'ma-row' }, pic, h('span', { class: 'ma-name' }, f.name), state);
			list.append(li);
			while (list.children.length > 4) list.firstChild.remove();
			return {
				set(t) { state.textContent = t; },
				thumb(url) {
					if (!url) return;
					clear(pic);
					pic.append(h('img', { src: url, alt: '' }));
				},
				done(t, bad = false) {
					state.textContent = t;
					li.classList.toggle('is-bad', bad);
					li.classList.add('is-done');
					done++;
					setHead();
				},
			};
		},
		close() {
			// Gone once everything is in: the summary toast takes over.
			el.classList.add('is-done');
			setTimeout(() => el.remove(), 600);
		},
	};
}

let busy = Promise.resolve();

/** Add files (File[] or FileList) to the report's runs. Resolves to the stored items. */
export function addFiles(ctx, files) {
	const list = [...(files || [])];
	const job = busy.then(() => addNow(ctx, list));
	busy = job.catch(() => {});
	return job;
}

async function addNow(ctx, list) {
	const ok = list.filter(isMediaFile);
	const skipped = list.length - ok.length;
	if (!ok.length) {
		if (list.length) toast('Only photos and video can be added here');
		return [];
	}
	if (!ctx.report().runs.length) {
		toast('Open an experiment first');
		return [];
	}
	if (!canAdd(ctx)) {
		toast('Photos and video are added by the class and the organisers');
		return [];
	}
	const batch = 'u' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
	const panel = progressPanel(ok.length);
	const added = [];
	const fails = [];
	let outside = 0;
	for (const f of ok) {
		const row = panel.row(f);
		try {
			const cap = await probe(f);
			const video = isVideoFile(f) || (cap.durS > 0 && !(f.type || '').startsWith('image/'));
			const pick = chooseRun(ctx, cap.ms);
			if (!pick.runId) throw new Error('No run to place it on');
			row.set(video ? 'Reading video' : 'Resizing');
			const prep = video ? await prepareVideo(f, cap) : await prepareImage(f, cap);
			row.thumb(prep.thumb);
			let atMs = cap.ms;
			let timeSrc = cap.src;
			if (!Number.isFinite(atMs)) {
				atMs = msAtX(ctx, pick.runId, ctx.cursorX()) ?? (ctx.run(pick.runId) || {}).t0Ms ?? 0;
				timeSrc = 'manual';
			}
			if (!pick.inside) outside++;
			row.set('Saving');
			const item = {
				runId: pick.runId, kind: video ? 'video' : 'image', file: '', name: f.name, atMs, timeSrc, shiftS: 0,
				durS: video && prep.durS > 0 ? prep.durS : null, caption: '', w: prep.w || null, h: prep.h || null,
				thumb: prep.thumb || null, by: (ctx.me && (ctx.me.name || ctx.me.id)) || undefined, batch,
			};
			const saved = await ctx.store.addMedia(item, prep.blob);
			added.push(saved);
			ctx.setMedia([...ctx.media().filter((m) => m.id !== saved.id), saved]);
			row.done(pick.inside ? sinceStart(ctx, saved) : 'No run at this time', !pick.inside);
		} catch (e) {
			console.warn('Could not add', f.name, e);
			const why = e.user ? e.message
				: e.code === 'sign_in' ? 'Sign in to add photos'
					: e.code === 'no_upload' ? 'Photos and video are added by the class and the organisers'
						: e.code === 'quota_exceeded' ? (e.message || 'Too large')
							: e.code === 'need_name' ? 'Choose the name others will see first'
								: 'Could not be read or saved';
			fails.push({ name: f.name, why });
			row.done(fails[fails.length - 1].why, true);
		}
	}
	panel.close();
	summarise(ctx, added, outside, fails, skipped);
	return added;
}

function counted(added) {
	const p = added.filter((m) => m.kind !== 'video').length;
	const v = added.length - p;
	const one = (n, w) => `${n} ${w}${n === 1 ? '' : w === 'photo' ? 's' : 's'}`;
	if (p && v) return `${one(p, 'photo')} and ${one(v, 'video')}`;
	return p ? one(p, 'photo') : one(v, 'video');
}

function summarise(ctx, added, outsideAtAdd, fails, skipped) {
	const outside = added.filter((m) => notPlaced(ctx, m)).length;
	// One toast for the whole upload (a second one would replace it).
	const parts = [];
	const actions = [];
	if (added.length) {
		const placed = added.length - outside;
		const camera = added.every((m) => m.timeSrc === 'exif' || m.timeSrc === 'exif-local' || m.timeSrc === 'video');
		const guessed = added.filter((m) => m.timeSrc === 'file' || m.timeSrc === 'manual').length;
		if (outside) {
			parts.push(`${placed} placed. ${outside} ${outside === 1 ? "doesn't" : "don't"} match any run's time`);
			const off = added.filter((m) => notPlaced(ctx, m));
			const first = off[0] || added[0];
			actions.push({ label: 'Review', onClick: () => ctx.emit('media:open', { id: first.id, filter: 'unplaced' }) });
		} else {
			parts.push(`${counted(added)} placed by ${camera ? 'their camera time' : guessed ? 'file date; check them' : 'their time'}`);
			const first = added.find((m) => m.timeSrc === 'file' || m.timeSrc === 'manual') || added[0];
			actions.push({ label: 'Adjust times', onClick: () => ctx.emit('media:open', { id: first.id, adjust: true, scope: 'one' }) });
		}
	}
	if (fails.length) parts.push(fails.length === 1 ? `${fails[0].name}: ${fails[0].why}` : `${fails.length} files could not be added: ${fails[0].why}`);
	if (skipped) parts.push(`${skipped} file${skipped === 1 ? ' was' : 's were'} not a photo or video`);
	if (!parts.length) return;
	const text = parts.join(' · ');
	toast(text, { ms: 10000, actions, avoid: document.querySelector('.block-media') });
	ctx.announce(text);
}

/** Open the file chooser (no `capture`, so phones offer the camera or the library). */
export function chooseFiles(ctx) {
	if (!canAdd(ctx)) {
		toast('Photos and video are added by the class and the organisers');
		return;
	}
	const input = h('input', { type: 'file', accept: 'image/*,video/*', multiple: true, class: 'sr-only', tabindex: '-1', 'aria-hidden': 'true' });
	input.addEventListener('change', () => {
		if (input.files && input.files.length) addFiles(ctx, input.files);
		input.remove();
	});
	input.addEventListener('cancel', () => input.remove());
	document.body.append(input);
	input.click();
}

// ---------- page-wide drop ----------

function draggingMedia(e) {
	const dt = e.dataTransfer;
	if (!dt || ![...(dt.types || [])].includes('Files')) return false;
	const items = [...(dt.items || [])].filter((i) => i.kind === 'file');
	if (!items.length) return true;
	if (items.some((i) => /^(image|video)\//.test(i.type))) return true;
	return items.every((i) => !i.type);
}

function installDrop(ctx) {
	const hint = h('div', { class: 'ma-drop', hidden: true, 'aria-hidden': 'true' },
		h('div', { class: 'ma-drop-in' }, micon('upload', 28), h('span', null, 'Drop to place them on the charts by their time')));
	document.body.append(hint);
	let depth = 0;
	const active = () => ctx.report().runs.length > 0 && !document.querySelector('dialog[open]:modal');
	const hide = () => {
		depth = 0;
		hint.hidden = true;
	};
	document.addEventListener('dragenter', (e) => {
		if (!active() || !draggingMedia(e) || !canAdd(ctx)) return;
		depth++;
		hint.hidden = false;
	});
	document.addEventListener('dragover', (e) => {
		if (!active() || !draggingMedia(e)) return;
		e.preventDefault();
		if (!canAdd(ctx)) {
			// No drop here, and the browser must not open the file instead.
			e.dataTransfer.dropEffect = 'none';
			return;
		}
		e.dataTransfer.dropEffect = 'copy';
		hint.hidden = false;
	});
	document.addEventListener('dragleave', () => {
		depth = Math.max(0, depth - 1);
		if (!depth) hint.hidden = true;
	});
	document.addEventListener('drop', (e) => {
		if (hint.hidden && !active()) return;
		if (!draggingMedia(e)) return hide();
		e.preventDefault();
		hide();
		if (canAdd(ctx)) addFiles(ctx, e.dataTransfer.files);
	});
	window.addEventListener('blur', hide);
}

/** Wire this slice into the page. */
export function install(ctx) {
	installDrop(ctx);
	ctx.on('report', () => loadMedia(ctx));
	ctx.on('runs', () => loadMedia(ctx));
	loadMedia(ctx, true);
	window.__labMedia = { addFiles: (files) => addFiles(ctx, files) };
}
