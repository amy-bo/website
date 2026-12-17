// Report document: defaults, defensive validation, immutable edits, share-link encoding, undo history.
// Pure: no DOM, no fetch, no Date.now().

const MAX_RUNS = 8;
// Not a design limit: a guard against hostile or broken input. What really bounds a report is its stored size (each
// person keeps up to about 900 KB of reports on the server, and a share link holds up to 400,000 characters).
export const MAX_BLOCKS = 2000;
const MAX_SHARE_CHARS = 400000;
const MEASURES = ['mu', 'doubling', 'lag', 't2x', 'max', 'change', 'auc'];
const DEFAULT_MEASURES = ['mu', 'doubling', 'lag', 'max'];
const BLOCK_TYPES = ['chart', 'stats', 'log', 'note', 'media', 'section', 'links', 'model'];
const SECTION_STARTS = ['expanded', 'collapsed', 'fixed'];
const SHADE_SLOTS = 6; // background tints a chart's shading can use per value (lab.css --sh1..--sh6)
const ALIGNS = ['start', 'clock', 'match'];
const SHOW_KEYS = ['events', 'media', 'periods', 'fit', 'group', 'verdict'];

/** Cap a value to a trimmed string of at most `max` characters ('' when not a string). */
function str(x, max) {
	return typeof x === 'string' ? x.slice(0, max) : '';
}

/** Return a finite number clamped to [lo, hi], or `dflt` when the input is not a finite number. */
function num(x, dflt, lo = -1e9, hi = 1e9) {
	if (typeof x !== 'number' || !Number.isFinite(x)) return dflt;
	return Math.min(hi, Math.max(lo, x));
}

/** Series keys a report may name: od + angle, 'od*' (all angles), 'od', 'gr', 'temp'. */
const METRIC_RE = /^(od\d{1,3}|od\*|od|gr|temp)$/;

/** Return a valid metric key or `dflt`. */
function metricOf(x, dflt) {
	return typeof x === 'string' && METRIC_RE.test(x) ? x : dflt;
}

/** Return one of `list` or `dflt`. */
function oneOf(x, list, dflt) {
	return list.includes(x) ? x : dflt;
}

/** Return a valid ascending [a, b] pair of finite numbers, else null. */
function pair(x) {
	if (!Array.isArray(x) || x.length !== 2) return null;
	const a = num(x[0], NaN, -1e15, 1e15);
	const b = num(x[1], NaN, -1e15, 1e15);
	return Number.isFinite(a) && Number.isFinite(b) && a < b ? [a, b] : null;
}

/** Return the defaults for a block type (without an id). */
function blockDefaults(type) {
	switch (type) {
		case 'chart':
			return { type, metric: 'od90', layout: 'overlay', norm: 'raw', scale: 'linear', smoothS: 0, y: null,
				show: { events: true, media: true, periods: true, fit: false, group: false, verdict: true }, tight: false, title: '',
				extra: [], multi: false, style0: null, runM: {}, split: 'run', y2: null, grid: {}, asTable: false, shadeHide: [], shadeOn: null, shadeColours: {}, parent: null };
		case 'stats':
			return { type, metric: 'od90', window: 'view', measures: DEFAULT_MEASURES.slice(), setup: false, title: '', parent: null };
		case 'log':
			return { type, cats: [], q: '', levels: [], pinned: [], title: '', parent: null };
		case 'note':
			return { type, md: '', parent: null };
		case 'media':
			return { type, layout: 'strip', kind: 'all', title: '', parent: null };
		case 'section':
			return { type, title: '', start: 'expanded', parent: null };
		case 'links':
			return { type, items: [], title: '', parent: null };
		case 'model':
			return { type, src: '', title: '', parent: null };
		default:
			return null;
	}
}

/** Make a unique block id from a counter so that normalisation stays deterministic. */
function freshId(used) {
	for (let n = used.size + 1; ; n++) {
		const id = 'b' + n.toString(36).padStart(6, '0');
		if (!used.has(id)) return id;
	}
}

/** Clean a list of short strings. */
function strList(x, maxItems, maxLen) {
	if (!Array.isArray(x)) return [];
	const out = [];
	for (const s of x) {
		if (typeof s === 'string' && s && out.length < maxItems && !out.includes(s.slice(0, maxLen))) out.push(s.slice(0, maxLen));
	}
	return out;
}

const LINE_WIDTHS = [1, 1.5, 2, 3];
/** A line style { colour -1..8, dash 0..3, width }, or null. */
function cleanStyle(st) {
	if (!st || typeof st !== 'object' || Array.isArray(st)) return null;
	return {
		colour: Number.isInteger(st.colour) && st.colour >= -1 && st.colour <= 8 ? st.colour : -1,
		dash: Number.isInteger(st.dash) && st.dash >= 0 && st.dash <= 3 ? st.dash : 0,
		width: LINE_WIDTHS.includes(st.width) ? st.width : null,
	};
}
/** A chart's extra measures: unique, not the main one, at most 6; colour -1 = each run's own, 0..7 a series colour, 8 ink. */
function cleanExtra(list, main) {
	const out = [];
	if (main === 'od*') return out;
	for (const e of list.slice(0, 12)) {
		if (!e || typeof e !== 'object') continue;
		const metric = metricOf(e.metric, null);
		if (!metric || metric === 'od*' || metric === main || out.some((x) => x.metric === metric) || out.length >= 6) continue;
		out.push({
			metric, axis: e.axis === 'l' ? 'l' : 'r',
			colour: Number.isInteger(e.colour) && e.colour >= -1 && e.colour <= 8 ? e.colour : -1,
			dash: Number.isInteger(e.dash) && e.dash >= 0 && e.dash <= 3 ? e.dash : 1,
			width: LINE_WIDTHS.includes(e.width) ? e.width : null,
		});
	}
	return out;
}

/** Grid lines per axis ('x', 'y', 'y2'): major and minor on or off, major spacing (axis units; hours for time), minor divisions, line type and colour. */
function cleanGrid(g) {
	const out = {};
	if (!g || typeof g !== 'object' || Array.isArray(g)) return out;
	for (const ax of ['x', 'y', 'y2']) {
		const a = g[ax];
		if (!a || typeof a !== 'object') continue;
		out[ax] = {
			major: a.major !== false,
			minor: a.minor === true,
			step: typeof a.step === 'number' && Number.isFinite(a.step) && a.step > 0 ? a.step : null,
			minorN: Number.isInteger(a.minorN) && a.minorN >= 2 && a.minorN <= 10 ? a.minorN : 5,
			dash: Number.isInteger(a.dash) && a.dash >= 0 && a.dash <= 2 ? a.dash : 0,
			colour: Number.isInteger(a.colour) && a.colour >= 0 && a.colour <= 2 ? a.colour : 0,
		};
	}
	return out;
}

/** Sanitise one block against its type defaults; returns null for an unknown type. Id is left as given (string) or ''. */
function cleanBlock(b) {
	if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
	const d = blockDefaults(b.type);
	if (!d) return null;
	const out = { id: str(b.id, 24).replace(/[^A-Za-z0-9_-]/g, ''), type: d.type };
	switch (d.type) {
		case 'chart': {
			const show = b.show && typeof b.show === 'object' ? b.show : {};
			out.metric = metricOf(b.metric, d.metric);
			out.layout = oneOf(b.layout, ['overlay', 'grid'], d.layout);
			out.norm = oneOf(b.norm, ['raw', 'fold', 'delta', 'unit'], d.norm);
			out.scale = oneOf(b.scale, ['linear', 'log'], d.scale);
			out.smoothS = num(b.smoothS, 0, 0, 1e6);
			out.y = pair(b.y);
			out.show = {};
			for (const k of SHOW_KEYS) out.show[k] = typeof show[k] === 'boolean' ? show[k] : d.show[k];
			out.tight = b.tight === true; // true: y fits the data tightly ("Fit to data"); false: linear OD includes zero
			out.title = str(b.title, 80);
			// More measures on the same chart (overlay): each on the left or right axis, with its own line style.
			// Older reports' metric2 becomes one on the right.
			out.extra = cleanExtra(Array.isArray(b.extra) && b.extra.length ? b.extra : b.metric2 ? [{ metric: b.metric2, axis: 'r' }] : [], out.metric);
			// Several measures at once ("Multiple measures" in the measure box); off: one measure for every experiment.
			// (Turning it off clears extra; extra measures or all angles imply it.)
			out.multi = b.multi === true || out.extra.length > 0 || out.metric === 'od*';
			out.style0 = cleanStyle(b.style0); // the first measure's line style; null = each experiment's colour, solid
			// Per experiment, which of the chart's measures it shows (multiple measures only); missing = all of them.
			out.runM = {};
			if (out.multi && b.runM && typeof b.runM === 'object' && !Array.isArray(b.runM)) {
				for (const [id, list] of Object.entries(b.runM).slice(0, 8)) {
					if (typeof id !== 'string' || id.length > 200 || !Array.isArray(list)) continue;
					const keys = [...new Set(list.map((k) => metricOf(k, null)).filter((k) => k && k !== 'od*'))].slice(0, 8);
					if (keys.length) out.runM[id] = keys;
				}
			}
			// Side by side with several measures: one small chart per experiment ('run') or per measure ('measure').
			out.split = oneOf(b.split, ['run', 'measure'], 'run');
			out.y2 = pair(b.y2);
			out.grid = cleanGrid(b.grid);
			out.asTable = b.asTable === true; // opens as its table (the "Table" section type)
			// Background shading by the logged setting (electrolysis %): values switched off, and a tint slot per value.
			out.shadeHide = strList(b.shadeHide, 20, 12); // older reports: electrolysis values switched off
			// The on/off signals shaded (keys such as 'el-5', 'pulse', 'sparge', 'presence'); null = the defaults.
			out.shadeOn = Array.isArray(b.shadeOn) ? strList(b.shadeOn, 30, 40) : null;
			out.shadeColours = {};
			if (b.shadeColours && typeof b.shadeColours === 'object' && !Array.isArray(b.shadeColours)) {
				for (const [k, v] of Object.entries(b.shadeColours).slice(0, 30)) {
					if (typeof k === 'string' && k.length <= 40 && Number.isInteger(v) && v >= 0 && v < SHADE_SLOTS) out.shadeColours[k] = v;
				}
			}
			break;
		}
		case 'stats': {
			const w = pair(b.window);
			out.metric = metricOf(b.metric, d.metric);
			out.window = w || (b.window === 'all' ? 'all' : 'view');
			out.measures = Array.isArray(b.measures) ? MEASURES.filter((m) => b.measures.includes(m)) : d.measures.slice();
			out.setup = b.setup === true; // true: include logged set-up time at the start of a run
			out.title = str(b.title, 80);
			break;
		}
		case 'log':
			out.cats = strList(b.cats, 50, 40);
			out.q = str(b.q, 200);
			out.levels = strList(b.levels, 10, 20);
			out.pinned = strList(b.pinned, 50, 160); // keys of pinned entries: `${runId}|${iso}`
			out.title = str(b.title, 80);
			break;
		case 'note':
			out.md = str(b.md, 20000);
			break;
		case 'media':
			out.layout = oneOf(b.layout, ['strip', 'grid'], d.layout);
			out.kind = oneOf(b.kind, ['all', 'image', 'video'], d.kind);
			out.title = str(b.title, 80);
			break;
		case 'section':
			out.title = str(b.title, 120);
			out.start = oneOf(b.start, SECTION_STARTS, d.start);
			break;
		case 'links':
			out.items = [];
			if (Array.isArray(b.items)) {
				for (const it of b.items) {
					if (!it || typeof it !== 'object' || out.items.length >= 50) continue;
					const url = linkUrl(it.url);
					if (url) out.items.push({ text: str(it.text, 120).trim(), url });
				}
			}
			out.title = str(b.title, 80);
			break;
		case 'model':
			out.src = linkUrl(b.src) || '';
			out.title = str(b.title, 80);
			break;
	}
	// The section a block sits in (a section's id), or null at the top level; checked against the report later.
	out.parent = typeof b.parent === 'string' && b.parent ? str(b.parent, 24).replace(/[^A-Za-z0-9_-]/g, '') || null : null;
	return out;
}

/** An http(s) address, or a site path starting with one '/', else ''. Never javascript: or data:. */
function linkUrl(x) {
	if (typeof x !== 'string') return '';
	const t = x.trim().slice(0, 2000);
	if (/^\/(?!\/)[^\s]*$/.test(t)) return t;
	if (!/^https?:\/\//i.test(t)) return '';
	try {
		const u = new URL(t);
		return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
	} catch {
		return '';
	}
}

/**
 * Make every block's parent valid: a section that exists, with no loop (a section inside itself, however deep);
 * anything else goes to the top level. Children keep their order in the flat list.
 */
function fixParents(blocks) {
	const byId = new Map(blocks.map((b) => [b.id, b]));
	for (const b of blocks) {
		const p = b.parent && byId.get(b.parent);
		if (!p || p.type !== 'section' || p === b) b.parent = null;
	}
	for (const b of blocks) {
		const seen = new Set([b.id]);
		let p = b.parent;
		while (p) {
			if (seen.has(p)) { b.parent = null; break; }
			seen.add(p);
			p = byId.get(p) ? byId.get(p).parent : null;
		}
	}
	return blocks;
}

/** The ids of a block and every block inside it (sections nest to any depth). */
export function subtreeIds(report, id) {
	const out = new Set([id]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const b of report.blocks) if (b.parent && out.has(b.parent) && !out.has(b.id)) { out.add(b.id); grew = true; }
	}
	return out;
}

/** The blocks directly inside a section (or at the top level for null), in order. */
export function childrenOf(report, parentId) {
	return report.blocks.filter((b) => (b.parent || null) === (parentId || null));
}

/** Sanitise a run reference; returns null when the id is unusable. Colour is left as given or -1. */
function cleanRef(r) {
	if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
	const id = str(r.id, 120);
	if (!id) return null;
	const name = str(r.name, 40).trim();
	const group = str(r.group, 40).trim();
	return {
		id,
		colour: Number.isInteger(r.colour) && r.colour >= 0 && r.colour < MAX_RUNS ? r.colour : -1,
		name: name || null,
		group: group || null,
		shiftH: num(r.shiftH, 0, -1e5, 1e5),
		hidden: r.hidden === true,
	};
}

/** Give each ref a unique colour slot 0..7, keeping valid first-come choices. */
function assignColours(refs) {
	const taken = new Set();
	for (const r of refs) {
		if (r.colour >= 0 && !taken.has(r.colour)) taken.add(r.colour);
		else r.colour = -1;
	}
	for (const r of refs) {
		if (r.colour < 0) {
			let c = 0;
			while (taken.has(c)) c++;
			r.colour = c;
			taken.add(c);
		}
	}
	return refs;
}

/** Make unique ids for a list of blocks (cleaned), re-iding blanks and duplicates. */
function uniqueIds(blocks) {
	const used = new Set();
	for (const b of blocks) {
		if (b.id && !used.has(b.id)) used.add(b.id);
		else b.id = '';
	}
	for (const b of blocks) {
		if (!b.id) {
			b.id = freshId(used);
			used.add(b.id);
		}
	}
	return blocks;
}

/** Return a fresh block id from `rnd`: 'b' plus six base36 characters. */
function randomId(rnd) {
	let s = 'b';
	for (let i = 0; i < 6; i++) s += Math.floor(rnd() * 36).toString(36);
	return s;
}

/** Make a new block of a type with defaults, overridden by `patch`; throws Error('bad_block_type') for an unknown type. */
export function newBlock(type, patch = {}, rnd = Math.random) {
	const d = blockDefaults(type);
	if (!d) throw new Error('bad_block_type');
	const merged = { ...d, ...(patch && typeof patch === 'object' ? patch : {}), type };
	if (typeof merged.id !== 'string' || !merged.id) merged.id = randomId(rnd);
	const out = cleanBlock(merged);
	if (!out.id) out.id = randomId(rnd);
	return out;
}

/**
 * Change the time axis. Fixed Numbers windows are hours on the old axis, so they go back to 'view' in the same edit;
 * returns { report, reset } where reset counts those blocks.
 */
export function setAlign(report, align) {
	const a = oneOf(align, ALIGNS, report.align);
	if (a === report.align) return { report, reset: 0 };
	let reset = 0;
	const blocks = report.blocks.map((b) => {
		if (b.type !== 'stats' || !Array.isArray(b.window)) return b;
		reset++;
		return { ...b, window: 'view' };
	});
	return { report: { ...report, align: a, x: null, blocks }, reset };
}

/** Make an empty report with one default OD chart. */
/** The chart a new report opens with: every OD angle (one line each, named by angle), smoothed so it reads at a glance. */
export const FIRST_CHART = { metric: 'od*', multi: true, smoothS: 1800 };

export function newReport(rnd = Math.random) {
	return { v: 1, title: '', runs: [], align: 'start', matchLevel: null, matchMetric: 'od90', x: null, map: true, blocks: [newBlock('chart', FIRST_CHART, rnd)] };
}

/** Make any JSON value into a valid Report: defaults filled, bad parts dropped or clamped, 8 runs and 40 blocks at most. */
export function normaliseReport(obj) {
	const o = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
	const seen = new Set();
	const refs = [];
	if (Array.isArray(o.runs)) {
		for (const r of o.runs) {
			const ref = cleanRef(r);
			if (!ref || seen.has(ref.id) || refs.length >= MAX_RUNS) continue;
			seen.add(ref.id);
			refs.push(ref);
		}
	}
	let blocks;
	if (Array.isArray(o.blocks)) {
		blocks = [];
		for (const b of o.blocks) {
			const c = cleanBlock(b);
			if (c && blocks.length < MAX_BLOCKS) blocks.push(c);
		}
		uniqueIds(blocks);
		fixParents(blocks);
	} else {
		blocks = uniqueIds([cleanBlock({ type: 'chart' })]);
	}
	return {
		v: 1,
		title: str(o.title, 120),
		runs: assignColours(refs),
		align: oneOf(o.align, ALIGNS, 'start'),
		matchLevel: num(o.matchLevel, null, -1e9, 1e9),
		matchMetric: o.matchMetric === 'od*' ? 'od90' : metricOf(o.matchMetric, 'od90'),
		x: pair(o.x),
		map: o.map !== false, // the time map (overview with the zoom window); off: hidden
		blocks,
	};
}

/** Add a run (lowest free colour slot unless the patch names a free one); throws Error('max_runs') at 8; a run already present is left alone. */
export function addRun(report, runId, patch = {}) {
	if (report.runs.some((r) => r.id === runId)) return report;
	if (report.runs.length >= MAX_RUNS) throw new Error('max_runs');
	const used = new Set(report.runs.map((r) => r.colour));
	const ref = cleanRef({ ...(patch || {}), id: runId });
	if (!ref) return report;
	if (ref.colour < 0 || used.has(ref.colour)) {
		let c = 0;
		while (used.has(c)) c++;
		ref.colour = c;
	}
	return { ...report, runs: [...report.runs, ref] };
}

/** Remove a run; its colour slot becomes free for later additions. */
export function removeRun(report, runId) {
	return { ...report, runs: report.runs.filter((r) => r.id !== runId) };
}

/** Change fields of a run reference (id is fixed; a colour already used by another run is ignored). */
export function patchRun(report, runId, patch) {
	return {
		...report,
		runs: report.runs.map((r) => {
			if (r.id !== runId) return r;
			const ref = cleanRef({ ...r, ...(patch || {}), id: r.id });
			if (ref.colour < 0 || report.runs.some((o) => o !== r && o.colour === ref.colour)) ref.colour = r.colour;
			return ref;
		}),
	};
}

/** Insert a block (sanitised, re-id'd if its id is taken) at an index or the end; throws Error('max_blocks') at MAX_BLOCKS. */
export function addBlock(report, block, index) {
	if (report.blocks.length >= MAX_BLOCKS) throw new Error('max_blocks');
	const c = cleanBlock(block);
	if (!c) throw new Error('bad_block_type');
	const used = new Set(report.blocks.map((b) => b.id));
	if (!c.id || used.has(c.id)) c.id = freshId(used);
	const at = Number.isInteger(index) ? Math.min(report.blocks.length, Math.max(0, index)) : report.blocks.length;
	const blocks = report.blocks.slice();
	blocks.splice(at, 0, c);
	return { ...report, blocks: fixParents(blocks) };
}

/** Where a new block goes to be the last thing inside a section (or the report, for null): its flat index. */
export function endIndexOf(report, parentId) {
	if (!parentId) return report.blocks.length;
	const ids = subtreeIds(report, parentId);
	let last = report.blocks.findIndex((b) => b.id === parentId);
	report.blocks.forEach((b, i) => { if (ids.has(b.id)) last = Math.max(last, i); });
	return last + 1;
}

/** Change fields of a block (id and type are fixed). */
export function patchBlock(report, id, patch) {
	return {
		...report,
		blocks: fixParents(report.blocks.map((b) => (b.id === id ? cleanBlock({ ...b, ...(patch || {}), id: b.id, type: b.type }) : b))),
	};
}

/**
 * Move a block to a new index (clamped). A section moves with everything inside it. Within a section the index counts
 * the flat list, as at the top level; moveSibling() is the up/down step that skips over whole sections.
 */
export function moveBlock(report, id, toIndex) {
	const from = report.blocks.findIndex((b) => b.id === id);
	if (from < 0) return report;
	const ids = subtreeIds(report, id);
	const moving = report.blocks.filter((b) => ids.has(b.id));
	const rest = report.blocks.filter((b) => !ids.has(b.id));
	const at = Math.min(rest.length, Math.max(0, Number.isInteger(toIndex) ? toIndex : from));
	rest.splice(at, 0, ...moving);
	return { ...report, blocks: rest };
}

/** Move a block (with its contents) one place up (-1) or down (+1) among the blocks of its own section. */
export function moveSibling(report, id, dir) {
	const b = report.blocks.find((x) => x.id === id);
	if (!b) return report;
	const sibs = childrenOf(report, b.parent);
	const k = sibs.findIndex((x) => x.id === id);
	const other = sibs[k + (dir < 0 ? -1 : 1)];
	if (!other) return report;
	const ids = subtreeIds(report, id);
	const rest = report.blocks.filter((x) => !ids.has(x.id));
	const moving = report.blocks.filter((x) => ids.has(x.id));
	let at;
	if (dir < 0) at = rest.findIndex((x) => x.id === other.id);
	else {
		const oIds = subtreeIds(report, other.id);
		at = 0;
		rest.forEach((x, i) => { if (oIds.has(x.id)) at = i + 1; });
	}
	rest.splice(at, 0, ...moving);
	return { ...report, blocks: rest };
}

/** Remove a block, and everything inside it when it is a section. */
export function removeBlock(report, id) {
	const ids = subtreeIds(report, id);
	return { ...report, blocks: report.blocks.filter((b) => !ids.has(b.id)) };
}

/** Copy a block (a section with everything inside it) with new ids directly after the original; throws Error('max_blocks'). */
export function duplicateBlock(report, id, rnd = Math.random) {
	const i = report.blocks.findIndex((b) => b.id === id);
	if (i < 0) return report;
	const ids = subtreeIds(report, id);
	const src = report.blocks.filter((b) => ids.has(b.id));
	if (report.blocks.length + src.length > MAX_BLOCKS) throw new Error('max_blocks');
	const used = new Set(report.blocks.map((b) => b.id));
	const map = new Map();
	for (const b of src) {
		let nid = randomId(rnd);
		while (used.has(nid)) nid = randomId(rnd);
		used.add(nid);
		map.set(b.id, nid);
	}
	const copies = src.map((b) => {
		const c = JSON.parse(JSON.stringify(b));
		c.id = map.get(b.id);
		if (c.parent && map.has(c.parent)) c.parent = map.get(c.parent);
		return cleanBlock(c);
	});
	const at = endIndexOf(report, id) ;
	const blocks = report.blocks.slice();
	blocks.splice(at, 0, ...copies);
	return { ...report, blocks: fixParents(blocks) };
}

/** Return a clean name and its lower-case key, or null unless 2 to 24 letters, digits, spaces, hyphens or underscores. */
export function cleanName(s) {
	if (typeof s !== 'string') return null;
	const name = s.trim().replace(/\s+/g, ' ');
	if (name.length < 2 || name.length > 24 || !/^[\p{L}\p{N} _-]+$/u.test(name)) return null;
	return { name, key: name.toLowerCase() };
}

/** Drop every field of a clean object that equals the matching default. */
function omitDefaults(obj, dflt) {
	const out = {};
	for (const k of Object.keys(obj)) {
		if (JSON.stringify(obj[k]) !== JSON.stringify(dflt[k])) out[k] = obj[k];
	}
	return out;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Encode bytes as unpadded base64url. */
function b64urlEncode(bytes) {
	let out = '';
	for (let i = 0; i < bytes.length; i += 3) {
		const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
		out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
		if (i + 1 < bytes.length) out += B64[(n >> 6) & 63];
		if (i + 2 < bytes.length) out += B64[n & 63];
	}
	return out;
}

/** Decode base64url (padding and the standard alphabet tolerated) to bytes, or null when malformed. */
function b64urlDecode(s) {
	const t = s.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
	if (!/^[A-Za-z0-9_-]*$/.test(t) || t.length % 4 === 1) return null;
	const bytes = new Uint8Array(Math.floor((t.length * 3) / 4));
	let o = 0;
	for (let i = 0; i < t.length; i += 4) {
		let n = 0;
		let k = 0;
		for (; k < 4 && i + k < t.length; k++) n |= B64.indexOf(t[i + k]) << (18 - 6 * k);
		bytes[o++] = (n >> 16) & 255;
		if (k > 2) bytes[o++] = (n >> 8) & 255;
		if (k > 3) bytes[o++] = n & 255;
	}
	return bytes;
}

/** Encode a report as compact JSON (defaults omitted), UTF-8, base64url without padding. */
export function encodeShare(report) {
	const r = normaliseReport(report);
	const dflt = { v: 1, title: '', align: 'start', matchLevel: null, matchMetric: 'od90', x: null, map: true };
	const out = omitDefaults({ v: r.v, title: r.title, align: r.align, matchLevel: r.matchLevel, matchMetric: r.matchMetric, x: r.x, map: r.map }, dflt);
	out.runs = r.runs.map((ref) => omitDefaults(ref, { name: null, group: null, shiftH: 0, hidden: false }));
	out.blocks = r.blocks.map((b) => ({ id: b.id, type: b.type, ...omitDefaults(b, { ...blockDefaults(b.type), id: b.id, type: b.type }) }));
	return b64urlEncode(new TextEncoder().encode(JSON.stringify(out)));
}

/** Decode a share string to a normalised Report; null on anything malformed. */
export function decodeShare(str) {
	if (typeof str !== 'string' || !str || str.length > MAX_SHARE_CHARS) return null;
	try {
		const bytes = b64urlDecode(str.trim());
		if (!bytes) return null;
		const obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
		if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
		return normaliseReport(obj);
	} catch {
		return null;
	}
}

/** Undo/redo history of reports; consecutive identical reports are not recorded. */
/**
 * A few plain words for what changed from report a to report b ('remove run', 'add block', 'zoom', ...), for "Undone:"
 * and "Redone:" announcements. The first difference found wins; '' when nothing a person would name changed.
 */
export function describeChange(a, b) {
	if (!a || !b) return '';
	const ids = (r) => r.runs.map((x) => x.id);
	const bids = (r) => r.blocks.map((x) => x.id);
	const ra = ids(a);
	const rb = ids(b);
	if (rb.length > ra.length) return rb.length - ra.length > 1 ? 'add runs' : 'add run';
	if (rb.length < ra.length) return ra.length - rb.length > 1 ? 'remove runs' : 'remove run';
	const ba = bids(a);
	const bb = bids(b);
	if (bb.length > ba.length) return 'add block';
	if (bb.length < ba.length) return 'remove block';
	if (ba.join('|') !== bb.join('|')) return 'move block';
	if ((a.title || '') !== (b.title || '')) return 'rename report';
	if (a.align !== b.align || a.matchLevel !== b.matchLevel) return 'time axis change';
	for (let i = 0; i < a.runs.length; i++) {
		const x = a.runs[i];
		const y = b.runs[i];
		if (x.hidden !== y.hidden) return y.hidden ? 'hide run' : 'show run';
		if (x.colour !== y.colour) return 'run colour';
		if ((x.name || '') !== (y.name || '')) return 'rename run';
		if ((x.group || '') !== (y.group || '')) return 'run group';
		if ((x.shiftH || 0) !== (y.shiftH || 0)) return 'time shift';
	}
	for (let i = 0; i < a.blocks.length; i++) {
		const x = a.blocks[i];
		const y = b.blocks[i];
		if ((x.title || '') !== (y.title || '')) return 'rename block';
		if (JSON.stringify(x) !== JSON.stringify(y)) {
			if (JSON.stringify({ ...x, y: null }) === JSON.stringify({ ...y, y: null })) return 'zoom';
			return `${{ chart: 'chart', stats: 'statistics', log: 'log', note: 'text', media: 'photos', section: 'section', links: 'links', model: '3D model' }[y.type] || 'block'} settings`;
		}
	}
	if (JSON.stringify(a.x) !== JSON.stringify(b.x)) return 'zoom';
	return JSON.stringify(a) === JSON.stringify(b) ? '' : 'change';
}

export class History {
	/** Make a history that keeps at most `limit` states. */
	constructor(limit = 100) {
		this.limit = Math.max(1, limit | 0);
		this.items = [];
		this.keys = [];
		this.i = -1;
	}

	/** Record a report as the new current state, dropping any redo tail. */
	push(report) {
		const key = JSON.stringify(report);
		if (this.i >= 0 && this.keys[this.i] === key) return;
		this.items.length = this.i + 1;
		this.keys.length = this.i + 1;
		this.items.push(report);
		this.keys.push(key);
		if (this.items.length > this.limit) {
			this.items.shift();
			this.keys.shift();
		}
		this.i = this.items.length - 1;
	}

	/** Step back and return that report, or null at the oldest state. */
	undo() {
		if (this.i <= 0) return null;
		this.i--;
		return this.items[this.i];
	}

	/** Step forward and return that report, or null at the newest state. */
	redo() {
		if (this.i >= this.items.length - 1) return null;
		this.i++;
		return this.items[this.i];
	}

	/** True when an earlier state exists. */
	get canUndo() {
		return this.i > 0;
	}

	/** True when a later state exists. */
	get canRedo() {
		return this.i >= 0 && this.i < this.items.length - 1;
	}
}
