// App shell: state, the one commit(), undo/redo, event bus, run loading, alignment offsets, top bar, blocks,
// autosave draft, share-link loading. See blocks/index.js for the ctx API every block receives.
//
// UNITS (the one place): the UI works in aligned seconds (xS, as series.alignOffsetS). report.x is stored in report
// units, hours for 'start'/'match' and epoch milliseconds for 'clock'; toReport/fromReport below convert.

import * as R from '../core/report.js';
import * as S from '../core/series.js';
import { createSource, openIdbKv } from '../data/source.js';
import { createStore } from '../data/store.js';
import { exampleGroups } from '../data/examples.js';
import * as W from './widgets.js';
import { h, clear, icon, iconButton, toast, keepFocus } from './widgets.js';
import { chooserItems, createBlockView, loadBlockModules } from './blocks/index.js';
import * as lanes from './lanes.js';
import { createTray } from './tray.js';
import { openPicker, renderEmpty } from './picker.js';
import { createTimeline } from './timeline.js';
import { isFull } from './zoom-math.js';
import { unitWord } from '../core/time-axis.js';
import { config } from '../config.js';
import { dspLogo } from './logo.js';
import { renderAccount } from './account.js';
import { runSummary } from '../core/summary.js';

// Optional page modules written by other authors (each exports install(ctx)). Add a name when its file lands.
export const EXTRA_MODULES = ['save', 'media-add', 'lane-media', 'media-peek', 'media-viewer', 'blocks/stats'];

const DRAFT_KEY = 'dsp-lab:draft:v1';
const THEME_KEY = 'dsp-lab:theme';
const DEFAULT_EVENT_CATS = ['critical', 'fault', 'lab'];

// ---------- units ----------

/** Report units -> aligned seconds. */
function fromReportX(x, align) {
	return align === 'clock' ? x / 1000 : x * 3600;
}
/** Aligned seconds -> report units. */
function toReportX(xS, align) {
	return align === 'clock' ? xS * 1000 : xS / 3600;
}

// ---------- state and bus ----------

const state = {
	report: R.newReport(),
	runs: new Map(),
	failed: new Map(),
	loading: new Set(),
	media: [],
	cursorX: null,
	cursorOrigin: null,
	hoverRun: null,
	me: null,
	mode: 'local',
	liveX: null,
	eventCats: DEFAULT_EVENT_CATS.slice(),
	offsets: new Map(),
	matchLevel: null,
	catalogue: [],
	catalogueState: 'loading',
};
let undoStack = new R.History(100);
const bus = new Map();

function on(name, fn) {
	if (!bus.has(name)) bus.set(name, new Set());
	bus.get(name).add(fn);
	return () => bus.get(name).delete(fn);
}
function emit(name, payload) {
	for (const fn of [...(bus.get(name) || [])]) {
		try {
			fn(payload);
		} catch (e) {
			console.error(e);
		}
	}
}

// ---------- colours ----------

let colourCache = null;
let probe = null;

/** Resolve the eight series colours (and a few tokens) for the current theme through a probe element. */
function resolveColours() {
	if (!probe) {
		probe = h('span', { 'aria-hidden': 'true', style: { position: 'absolute', width: '0', height: '0', overflow: 'hidden' } });
		document.body.append(probe);
	}
	const out = {};
	for (const k of ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 'ink', 'ink2', 'rule', 'bg', 'paper', 'pru', 'warn', 'bad', 'sh1', 'sh2', 'sh3', 'sh4', 'sh5', 'sh6']) {
		probe.style.color = `var(--${k})`;
		out[k] = getComputedStyle(probe).color;
	}
	colourCache = out;
	return out;
}

/** A resolved token colour ('ink', 's3', ...) with optional alpha, as an rgba() string. */
export function tokenColour(name, alpha = 1) {
	const c = (colourCache || resolveColours())[name] || 'rgb(128,128,128)';
	if (alpha >= 1) return c;
	const m = /rgba?\(([^)]+)\)/.exec(c);
	if (!m) return c;
	const p = m[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3);
	return `rgba(${p.join(',')},${alpha})`;
}

// ---------- runs, offsets, ranges ----------

function refOf(id) {
	return state.report.runs.find((r) => r.id === id) || null;
}

/** Recompute the match level and every run's offset (cached on report + runs). */
let offsetKey = '';
function recomputeOffsets() {
	const r = state.report;
	const key = JSON.stringify([r.align, r.matchLevel, r.matchMetric, r.runs.map((x) => [x.id, x.shiftH, x.hidden]), [...state.runs.keys()]]);
	if (key === offsetKey) return;
	offsetKey = key;
	state.offsets.clear();
	let level = null;
	if (r.align === 'match') {
		if (Number.isFinite(r.matchLevel)) level = r.matchLevel;
		else {
			const list = r.runs.filter((x) => !x.hidden && S.seriesOf(state.runs.get(x.id), r.matchMetric))
				.map((x) => S.seriesOf(state.runs.get(x.id), r.matchMetric));
			level = list.length ? S.autoMatchLevel(list) : null;
		}
	}
	state.matchLevel = level;
	for (const ref of r.runs) {
		const run = state.runs.get(ref.id);
		if (!run) continue;
		const off = S.alignOffsetS(run, ref, { ...r, matchLevel: level });
		if (off === null) {
			const ser = S.seriesOf(run, r.matchMetric);
			const reason = !ser ? `no ${S.metricLabel(r.matchMetric).label}` : level === null ? 'no common level' : `does not stay above ${fmt.num(level)}`;
			// What the run does reach, as the match counts it (5-minute average), so the page can offer that level.
			let top = null;
			if (ser) {
				const sm = S.smooth(ser.t, ser.v, 300);
				for (let i = 0; i < sm.length; i++) if (Number.isFinite(sm[i]) && (top === null || sm[i] > top)) top = sm[i];
			}
			state.offsets.set(ref.id, { offsetS: (ref.shiftH || 0) * 3600, dimmed: true, reason, why: { level, metric: r.matchMetric, top } });
		} else state.offsets.set(ref.id, { offsetS: off, dimmed: false, reason: null });
	}
}

function visibleRuns() {
	const out = [];
	for (const ref of state.report.runs) {
		if (ref.hidden) continue;
		const run = state.runs.get(ref.id);
		const o = state.offsets.get(ref.id);
		if (!run || !o) continue;
		out.push({ ref, run, offsetS: o.offsetS, dimmed: o.dimmed, reason: o.reason, why: o.why || null });
	}
	return out;
}

function fullRange() {
	let a = Infinity;
	let b = -Infinity;
	for (const { run, offsetS } of visibleRuns()) {
		let first = 0;
		for (const s of Object.values(run.series)) if (s.t.length) first = Math.min(first, s.t[0]);
		a = Math.min(a, offsetS + first);
		b = Math.max(b, offsetS + Math.max(run.endS || 0, 60));
	}
	if (!(b > a)) return state.report.align === 'clock' ? [Date.now() / 1000 - 3600, Date.now() / 1000] : [0, 3600];
	return [a, b];
}

function committedView() {
	const x = state.report.x;
	if (!x) return null;
	return [fromReportX(x[0], state.report.align), fromReportX(x[1], state.report.align)];
}

function view() {
	return state.liveX || committedView() || fullRange();
}

// ---------- formatting ----------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const fmt = {
	/** Number to `sig` significant figures, no exponent for ordinary magnitudes. */
	num(v, sig = 3) {
		if (!Number.isFinite(v)) return '–';
		if (v === 0) return '0';
		const a = Math.abs(v);
		if (a >= 10 ** sig) return Math.round(v).toLocaleString('en-GB');
		if (a < 1e-6) return v.toExponential(1).replace('-', '−');
		const p = Number(v.toPrecision(sig));
		return (a < 1e-3 ? p.toFixed(Math.min(12, sig - 1 - Math.floor(Math.log10(a)))) : String(p)).replace('-', '−');
	},
	/** Epoch ms -> '4 Dec 14:32' (UTC, as series.xToLabel). */
	clock(ms, secs = false) {
		const d = new Date(ms);
		const p = (k) => String(k).padStart(2, '0');
		return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}${secs ? ':' + p(d.getUTCSeconds()) : ''}`;
	},
	/** Hours -> '1.5 h'. */
	hours(hrs) {
		return `${fmt.num(hrs, 3)} h`;
	},
	/** Aligned x -> short label. */
	x(xS) {
		return S.xToLabel(xS, state.report.align);
	},
	/** Aligned x -> longer label: '22 h 30 min' or '4 Dec 14:32:10'. */
	xLong(xS) {
		if (!Number.isFinite(xS)) return '';
		if (state.report.align === 'clock') return fmt.clock(xS * 1000, true) + ' UTC';
		return fmt.dur(xS);
	},
	/** Seconds -> '2 h 05 min', '35 min', '40 s' (signed). */
	dur(s) {
		const sign = s < 0 ? '−' : '';
		s = Math.abs(s);
		if (s < 60) return `${sign}${Math.round(s)} s`;
		if (s < 3600) return `${sign}${Math.round(s / 60)} min`;
		const hh = Math.floor(s / 3600);
		const mm = Math.round((s - hh * 3600) / 60);
		if (mm === 60) return `${sign}${hh + 1} h`;
		return mm ? `${sign}${hh} h ${String(mm).padStart(2, '0')} min` : `${sign}${hh} h`;
	},
	/** The x-axis title for the current alignment; unit 'hm' / 'hms' names zoomed-in labels ('Time since …'). */
	axisTitle(unit = 'h') {
		const t = fmt.axisTitleHours();
		return unit === 'hm' || unit === 'hms' ? t.replace(/^Hours/, unitWord(unit)) : t;
	},
	axisTitleHours() {
		const r = state.report;
		if (r.align === 'clock') return 'Clock time (UTC)';
		if (r.align === 'match') {
			const lv = state.matchLevel;
			return lv === null ? 'Hours since start' : `Hours since ${S.metricLabel(r.matchMetric).label} reached ${fmt.num(lv)}`;
		}
		const runs = visibleRuns();
		const ino = runs.filter((x) => /inoculat/i.test(x.run.t0What || '')).length;
		if (!runs.length || ino === runs.length) return runs.length ? 'Hours since inoculation' : 'Hours';
		if (ino === 0) return 'Hours since first reading';
		return 'Hours since each run’s start';
	},
};

// ---------- commit, undo, autosave ----------

function runIdsKey(r) {
	return r.runs.map((x) => x.id).join('|');
}

/** The one way to change the report. */
function commit(report, { history: hist = true } = {}) {
	const prev = state.report;
	state.report = report;
	if (hist) undoStack.push(report);
	afterChange(prev);
}

function afterChange(prev, { quiet = false } = {}) {
	if (prev.align !== state.report.align) state.liveX = null;
	if (runIdsKey(prev) !== runIdsKey(state.report)) ensureLoaded();
	recomputeOffsets();
	saveDraft();
	emit('report', { report: state.report, prev });
	const moved = !sameRange(prev.x, state.report.x) || prev.align !== state.report.align;
	if (moved) emit('range', { x: committedView(), live: false });
	renderShell();
	if (moved && !quiet && prev.align === state.report.align && state.report.runs.length) announceView();
}

/** Say what the charts now show: "Zoomed to 40 h to 41 h", or "Showing the whole run". */
function announceView() {
	const v = committedView();
	ctx.announce(v ? `Zoomed to ${fmt.x(v[0])} to ${fmt.x(v[1])}` : 'Showing the whole run');
}

function sameRange(a, b) {
	return (a === b) || (a && b && a[0] === b[0] && a[1] === b[1]);
}

// Undo and redo say what they changed back ("Undone: remove run"); focus that was in a removed part of the page
// lands on the first chart, else the tray.
function undo() {
	const r = undoStack.undo();
	if (!r) return;
	const prev = state.report;
	const restore = keepFocus('#main .block .chart', '#main .chip-main', '#main .add-run');
	state.report = r;
	afterChange(prev, { quiet: true });
	ctx.announce(`Undone: ${R.describeChange(r, prev) || 'last change'}`);
	restore();
}
function redo() {
	const r = undoStack.redo();
	if (!r) return;
	const prev = state.report;
	const restore = keepFocus('#main .block .chart', '#main .chip-main', '#main .add-run');
	state.report = r;
	afterChange(prev, { quiet: true });
	ctx.announce(`Redone: ${R.describeChange(prev, r) || 'last change'}`);
	restore();
}

let draftTimer = 0;
// While set, the report equal to this snapshot is not written as the draft (a report opened from a link or ?add=,
// or the empty page before a named report opens): the person's own draft stays until they edit.
let draftHold = null;
const draftSnap = (r) => JSON.stringify({ ...r, x: null });

function saveDraft() {
	clearTimeout(draftTimer);
	draftTimer = setTimeout(() => {
		if (draftHold !== null) {
			if (draftSnap(state.report) === draftHold) return;
			draftHold = null;
		}
		try {
			// savedKey: the saved report this draft is an edit of (save.js keeps it in META_KEY), so a reload of that
			// report restores only its own edits, never an older unrelated draft.
			let savedKey = null;
			try { savedKey = (JSON.parse(localStorage.getItem('dsp-lab:saved:v1') || 'null') || {}).key || null; } catch { savedKey = null; }
			if (state.report.runs.length) localStorage.setItem(DRAFT_KEY, JSON.stringify({ at: Date.now(), report: state.report, savedKey }));
			else localStorage.removeItem(DRAFT_KEY);
		} catch {
			// Storage full or blocked: the draft is a convenience only.
		}
	}, 300);
}

function readDraft() {
	try {
		const raw = localStorage.getItem(DRAFT_KEY);
		if (!raw) return null;
		const d = JSON.parse(raw);
		return d && d.report ? R.normaliseReport(d.report) : null;
	} catch {
		return null;
	}
}

// ---------- run loading ----------

function ensureLoaded() {
	for (const ref of state.report.runs) {
		const id = ref.id;
		if (state.runs.has(id) || state.loading.has(id)) continue;
		state.loading.add(id);
		source.load(id).then((run) => {
			state.runs.set(id, run);
			state.failed.delete(id);
		}, (e) => {
			state.failed.set(id, (e && e.message) || 'Could not load');
		}).finally(() => {
			state.loading.delete(id);
			offsetKey = '';
			recomputeOffsets();
			emit('runs', state.runs);
			emit('range', { x: committedView(), live: false });
			renderShell();
		});
	}
}

/** A new report starts with its chart only: Statistics and every other section come from the [+] chooser. */
function withNumbers(report) {
	return report;
}

/** Add runs (ids) to the report in one commit; examples get their group. */
function addRuns(ids, { noMaster = false } = {}) {
	let r = state.report;
	const first = r.runs.length === 0;
	// Opening one experiment on a blank page shows its master report, when it has one (else this blank report).
	if (first && !noMaster && ids.length === 1 && config.mode === 'api' && store && typeof store.masters === 'function') {
		store.masters().then((m) => {
			const x = m && m[ids[0]];
			if (x && state.report.runs.length === 0) emit('open:master', x);
			else addRuns(ids, { noMaster: true });
		}, () => addRuns(ids, { noMaster: true }));
		return;
	}
	for (const id of ids) {
		try {
			r = R.addRun(r, id, exampleGroups[id] ? { group: exampleGroups[id] } : {});
		} catch (e) {
			if (e.message === 'max_runs') {
				toast('A report holds at most eight runs');
				break;
			}
			throw e;
		}
	}
	if (r !== state.report) {
		// A new report's first chart follows the data: pick od90 or the first OD key once runs are known.
		if (first && r.runs.length) r = withNumbers(r);
		// The empty page (and its Open button) goes: focus moves to the first chart.
		const restore = keepFocus('#main .block-chart .chart', '#main .block .chart', '#main .chip-main');
		commit({ ...r, x: null });
		restore();
	}
}

// ---------- context for blocks ----------

const announceEl = h('div', { class: 'sr-only', 'aria-live': 'polite', id: 'announce' });
let announceTimer = 0;
let announceText = '';

let shortCache = { key: null, list: [] };
const measureApi = { fn: null, setRenderer(fn) { measureApi.fn = fn; }, renderer() { return measureApi.fn; } };

const ctx = {
	report: () => state.report,
	runs: () => state.runs,
	run: (id) => state.runs.get(id) || null,
	media: () => state.media,
	setMedia(list) {
		state.media = Array.isArray(list) ? list : [];
		emit('media', state.media);
	},
	cursorX: () => state.cursorX,
	hoverRun: () => state.hoverRun,
	view,
	fullRange,
	isZoomed: () => !isFull(view(), fullRange()),
	get me() { return state.me; },
	get mode() { return state.mode; },
	commit,
	/** Replace the report and start a fresh undo history (opening a saved report). */
	load(report) {
		const prev = state.report;
		state.report = report;
		undoStack = new R.History(100);
		undoStack.push(report);
		afterChange(prev);
	},
	/** Force a theme ('light' | 'dark') for a while (printing), or null to go back to the person's choice. */
	setThemeOverride(t) {
		themeOverride = t || null;
		applyTheme();
	},
	undo: () => undo(),
	redo: () => redo(),
	patchBlock(id, patch) {
		commit(R.patchBlock(state.report, id, patch));
	},
	insertBlock(type, patch = {}, afterId = null) {
		const b = R.newBlock(type, patch);
		const i = afterId ? state.report.blocks.findIndex((x) => x.id === afterId) : -1;
		try {
			commit(R.addBlock(state.report, b, i >= 0 ? i + 1 : undefined));
		} catch {
			toast(`A report holds at most ${R.MAX_BLOCKS} sections`);
			return null;
		}
		return b.id;
	},
	setCursor(x, origin) {
		state.cursorX = Number.isFinite(x) ? x : null;
		state.cursorOrigin = origin || null;
		emit('cursor', { x: state.cursorX, origin });
	},
	setRange(r, { live = false } = {}) {
		const full = fullRange();
		if (r && isFull(r, full)) r = null;
		if (live) {
			state.liveX = r || full;
			emit('range', { x: state.liveX, live: true });
			return;
		}
		state.liveX = null;
		const x = r ? [toReportX(r[0], state.report.align), toReportX(r[1], state.report.align)] : null;
		if (sameRange(x, state.report.x)) {
			emit('range', { x: committedView(), live: false });
			return;
		}
		commit({ ...state.report, x });
	},
	setHoverRun(id) {
		if (state.hoverRun === id) return;
		state.hoverRun = id || null;
		emit('hoverRun', state.hoverRun);
	},
	eventCats: () => state.eventCats,
	setEventCats(keys) {
		state.eventCats = Array.isArray(keys) ? keys.slice() : DEFAULT_EVENT_CATS.slice();
		emit('eventCats', state.eventCats);
	},
	visibleRuns,
	offsetS: (id) => (state.offsets.has(id) ? state.offsets.get(id).offsetS : null),
	xOf(id, tS) {
		const o = state.offsets.get(id);
		return o ? tS + o.offsetS : null;
	},
	colourOf(id, alpha = 1) {
		const ref = refOf(id);
		return tokenColour(`s${(ref ? ref.colour : 0) + 1}`, alpha);
	},
	colourVar(id) {
		const ref = refOf(id);
		return `var(--s${(ref ? ref.colour : 0) + 1})`;
	},
	token: tokenColour,
	nameOf(id) {
		const ref = refOf(id);
		if (ref && ref.name) return ref.name;
		const run = state.runs.get(id);
		if (run) return run.label;
		const c = state.catalogue.find((e) => e.id === id);
		return c ? c.label : id.split('/').pop();
	},
	/** Short display name: the shared start and end of the report's run names removed (series.shortLabels). */
	shortName(id) {
		const ids = state.report.runs.map((r) => r.id);
		const i = ids.indexOf(id);
		if (i < 0) return ctx.nameOf(id);
		const names = ids.map((x) => ctx.nameOf(x));
		const key = names.join('\u0001');
		if (shortCache.key !== key) shortCache = { key, list: S.shortLabels(names) };
		return shortCache.list[i];
	},
	matchLevel: () => state.matchLevel,
	runState(id) {
		if (state.runs.has(id)) return 'ready';
		if (state.failed.has(id)) return 'failed';
		return 'loading';
	},
	failure: (id) => state.failed.get(id) || null,
	units: {
		toReport: (r) => (r ? [toReportX(r[0], state.report.align), toReportX(r[1], state.report.align)] : null),
		fromReport: (x) => (x ? [fromReportX(x[0], state.report.align), fromReportX(x[1], state.report.align)] : null),
		toReportX: (xS) => toReportX(xS, state.report.align),
		fromReportX: (x) => fromReportX(x, state.report.align),
	},
	fmt,
	openMedia(id) {
		emit('media:open', { id });
	},
	lanes,
	measure: measureApi,
	h,
	widgets: W,
	toast,
	announce(text) {
		announceText = text;
		if (announceTimer) return;
		announceTimer = setTimeout(() => {
			announceTimer = 0;
			announceEl.textContent = announceText;
		}, 250);
	},
	showReadout(data) {
		renderReadout(data);
	},
	ui: {
		header(block, { title, placeholder, controls = [] }) {
			const ed = W.editableText('h2', title, placeholder, (t) => ctx.patchBlock(block.id, { title: t }), { label: 'Block title', cls: 'block-title-text' });
			ed.el.classList.add('block-title');
			const el = h('div', { class: 'block-head' }, ed.el, h('div', { class: 'block-controls' }, controls));
			el.setTitle = ed.set;
			return el;
		},
	},
	on,
	emit,
	addRuns,
	/** Open the experiment chooser to add one to this report. */
	addExperiment() {
		openPicker(ctx, { title: 'Add experiment', exclude: state.report.runs.map((r) => r.id) });
	},
	catalogue: () => state.catalogue,
	/** 'loading' | 'ready' | 'error' for the experiment list. */
	catalogueState: () => state.catalogueState,
	/** Re-read the experiment list (after an import or a removal); emits 'catalogue' (or 'catalogue:error'). */
	refreshCatalogue() {
		if (state.catalogueState === 'error') {
			state.catalogueState = 'loading';
			emit('catalogue:loading', null);
		}
		return source.catalogue().then((list) => {
			state.catalogue = list;
			state.catalogueState = 'ready';
			emit('catalogue', list);
			return list;
		}, (e) => {
			console.warn('Experiment list failed', e);
			if (state.catalogueState !== 'ready') {
				state.catalogueState = 'error';
				emit('catalogue:error', e);
			}
			throw e;
		});
	},
	get store() { return store; },
	get source() { return source; },
};

/** A ctx copy for one block whose subscriptions end with the block. */
function scopedCtx() {
	const offs = [];
	const c = Object.create(ctx);
	c.on = (name, fn) => {
		const off = on(name, fn);
		offs.push(off);
		return off;
	};
	c.dispose = () => offs.splice(0).forEach((f) => f());
	return c;
}

// ---------- DOM: shell ----------

let source;
let store;
const dom = {};
let tray;
let timeline;
const views = new Map();

function buildShell() {
	const titleEd = W.editableText('h1', state.report.title, 'Untitled report', (t) => commit({ ...state.report, title: t }), { label: 'Report title', cls: 'title-text' });
	dom.title = titleEd;
	setupTitle(titleEd);
	dom.undo = iconButton('undo', 'Undo (⌘Z)', undo);
	dom.redo = iconButton('redo', 'Redo (⇧⌘Z)', redo);
	dom.theme = h('button', { type: 'button', class: 'ib', onclick: cycleTheme });
	dom.share = iconButton('share', 'Share', () => emit('share:request', {}));
	// Save is an icon: AMYBO blue while there are changes not yet saved, quiet once everything is saved.
	dom.save = h('button', { type: 'button', class: 'ib ib-save', title: 'Save', 'aria-label': 'Save', onclick: () => emit('save:request', {}) }, icon('save'));
	dom.account = h('div', { class: 'account' });
	const home = h('a', { class: 'home', href: config.reportsHome || config.homeUrl || './', title: 'DSP: choose experiments' }, dspLogo('green'));
	const top = h('header', { class: 'top' },
		h('div', { class: 'top-in' },
			home,
			titleEd.el,
			h('span', { class: 'grow' }),
			h('div', { class: 'top-actions' }, dom.undo, dom.redo, dom.theme, dom.share, dom.save),
			dom.account));
	dom.trayHost = h('div', { class: 'tray-host' });
	dom.blocks = h('div', { class: 'blocks' });
	dom.endnotes = h('section', { class: 'endnotes', hidden: true, 'aria-labelledby': 'endnotes-h' });
	dom.empty = h('div', { class: 'empty-host' });
	// One line per experiment, from what its Pioreactor recorded (core/summary.js), above everything else.
	dom.summary = h('div', { class: 'run-summary', hidden: true });
	dom.main = h('main', { id: 'main', class: 'main' }, dom.empty, dom.summary, dom.trayHost, dom.blocks, dom.endnotes);
	dom.timelineHost = h('div', { class: 'timeline-host' });
	dom.readout = h('div', { class: 'readout', hidden: true, 'aria-hidden': 'true' });
	dom.foot = h('div', { class: 'foot' }, dom.readout, dom.timelineHost);
	// Under the server's <base href> a bare '#main' would leave the page: move focus by hand.
	const skip = h('a', { class: 'skip', href: '#main', onclick: (e) => { e.preventDefault(); dom.main.tabIndex = -1; dom.main.focus(); } }, 'Skip to the report');
	document.body.append(skip, top, dom.main, dom.foot, announceEl);
	tray = createTray(dom.trayHost, ctx, { onAdd: () => openPicker(ctx, { title: 'Add experiment', exclude: state.report.runs.map((r) => r.id) }) });
	timeline = createTimeline(dom.timelineHost, ctx);
	// Keyboard focus scrolled into view never lands under the sticky foot.
	new ResizeObserver(() => {
		const fh = dom.foot.hidden ? 0 : dom.foot.getBoundingClientRect().height;
		document.documentElement.style.setProperty('--foot-h', `${Math.round(fh + 16)}px`);
	}).observe(dom.foot);
	on('report', paintSummary);
	on('runs', paintSummary);
	applyTheme();
}

/** The experiments' one-line summaries: one line each, the name first when there are several (three at most). */
function paintSummary() {
	const refs = state.report.runs;
	clear(dom.summary);
	const many = refs.length > 1;
	for (const ref of refs.slice(0, 3)) {
		const run = state.runs.get(ref.id);
		if (!run) continue;
		const text = runSummary(run);
		if (!text) continue;
		dom.summary.append(h('p', null, many ? h('b', null, `${ctx.nameOf(ref.id)}: `) : null, text));
	}
	if (refs.length > 3) dom.summary.append(h('p', { class: 'muted' }, `and ${refs.length - 3} more`));
	dom.summary.hidden = !dom.summary.childNodes.length;
}

// ---------- the report title ----------
// "Untitled report" sits small beside the logo; a named report's title grows to the logo's height. A long title wraps
// onto more lines; a tap on a wrapped title fits it on one line instead (smaller), and another tap wraps it again.
// A title on one line edits on a tap; a wrapped or fitted one edits on a double tap (or Enter / F2 from the keyboard).
const FIT_KEY = 'dsp-lab:title-fit';
let titleFit = false;
try { titleFit = localStorage.getItem(FIT_KEY) === '1'; } catch { titleFit = false; }

function setupTitle(ed) {
	const wrap = ed.el;
	const span = wrap.querySelector('.edit');
	wrap.classList.add('title');
	const multiline = () => wrap.classList.contains('is-fit') || span.getClientRects().length > 1 || span.offsetHeight > parseFloat(getComputedStyle(span).lineHeight || '40') * 1.4;
	const editing = () => document.activeElement === span;
	// A tap that toggles must not start editing: stop the focus that pointerdown would give.
	span.addEventListener('pointerdown', (e) => {
		if (editing() || !wrap.classList.contains('is-named') || !multiline()) return;
		e.preventDefault();
	});
	span.addEventListener('click', (e) => {
		if (editing() || !wrap.classList.contains('is-named') || !multiline()) return;
		e.preventDefault();
		clearTimeout(span._tapT);
		span._tapT = setTimeout(() => {
			titleFit = !titleFit;
			try { localStorage.setItem(FIT_KEY, titleFit ? '1' : '0'); } catch { /* session only */ }
			paintTitle();
		}, 260);
	});
	span.addEventListener('dblclick', (e) => {
		clearTimeout(span._tapT);
		e.preventDefault();
		span.focus();
	});
	span.addEventListener('focus', () => wrap.classList.add('is-editing'));
	span.addEventListener('blur', () => { wrap.classList.remove('is-editing'); requestAnimationFrame(paintTitle); });
	new ResizeObserver(() => paintTitle()).observe(wrap.parentElement || wrap);
}

function paintTitle() {
	const wrap = dom.title && dom.title.el;
	if (!wrap) return;
	const span = wrap.querySelector('.edit');
	const named = !!state.report.title;
	wrap.classList.toggle('is-named', named);
	span.style.fontSize = '';
	wrap.classList.toggle('is-fit', named && titleFit);
	const long = named && (titleFit || span.getClientRects().length > 1);
	span.title = !named ? 'Name this report' : long ? (titleFit ? 'Tap to show the whole title; double tap to rename' : 'Tap to fit on one line; double tap to rename') : 'Rename';
	if (named && titleFit && document.activeElement !== span) {
		// Shrink the type until the whole title fits on one line; only at the page's smallest type (12 px) does an
		// ellipsis show what is cut.
		const MIN = 12;
		let f = parseFloat(getComputedStyle(span).fontSize) || 36;
		const fits = () => span.scrollWidth <= span.clientWidth + 1;
		if (!fits() && span.clientWidth > 0) {
			f = Math.max(MIN, Math.floor((f * span.clientWidth) / span.scrollWidth));
			span.style.fontSize = `${f}px`;
			while (!fits() && f > MIN) span.style.fontSize = `${--f}px`;
		}
		span.classList.toggle('is-cut', !fits());
	}
}

/** Flash an undo or redo button so a keyboard undo is seen where the buttons are. */
function flash(btn) {
	if (!btn || W.reducedMotion()) return;
	btn.classList.remove('is-flash');
	void btn.offsetWidth;
	btn.classList.add('is-flash');
	setTimeout(() => btn.classList.remove('is-flash'), 450);
}

function renderShell() {
	const r = state.report;
	const empty = r.runs.length === 0;
	document.body.classList.toggle('is-empty', empty);
	dom.title.set(r.title, 'Untitled report');
	paintTitle();
	document.title = `${r.title || 'Untitled report'} · DSP Lab`;
	dom.undo.disabled = !undoStack.canUndo;
	dom.redo.disabled = !undoStack.canRedo;
	// Nothing to save, share or export until a run is added.
	dom.save.disabled = empty;
	dom.share.disabled = empty;
	for (const b of document.querySelectorAll('.top-actions [aria-label="Export"]')) b.disabled = empty;
	if (empty) {
		if (!dom.empty.firstChild) renderEmpty(dom.empty, ctx);
	} else if (dom.empty.firstChild) W.clear(dom.empty);
	// A chart's legend manages the experiments; the tray stands in only when the report has no chart.
	dom.trayHost.hidden = empty || state.report.blocks.some((b) => b.type === 'chart');
	dom.blocks.hidden = empty;
	dom.foot.hidden = empty;
	tray.update();
	renderBlocks();
	timeline.update();
}

// ---------- blocks ----------

/**
 * A [+] (a plus in a square) between sections, at the end of each section's contents, and at the very top (shown when
 * the pointer touches the top line): opens the section chooser and puts the new section there, inside `parentId`
 * (null: the top level), before `beforeId` (null: at the end).
 */
function addBar(parentId, beforeId, { top = false } = {}) {
	const where = parentId ? 'in this section' : top ? 'above the first section' : 'here';
	const btn = h('button', { type: 'button', class: 'addbar-b', 'aria-label': `Add a section ${where}`, title: `Add a section ${where}`, 'aria-haspopup': 'menu' }, icon('plusSq', 20));
	btn.addEventListener('click', () => {
		W.menu(btn, chooserItems().map((t) => ({
			label: t.label,
			icon: t.icon,
			onSelect: () => {
				const patch = { ...t.patch, parent: parentId || null };
				const chart = state.report.blocks.find((b) => b.type === 'chart');
				if ((t.type === 'chart' || t.type === 'stats') && chart) patch.metric = chart.metric === 'od*' ? 'od90' : chart.metric;
				const b = R.newBlock(t.type, patch);
				const r = state.report;
				const index = beforeId ? r.blocks.findIndex((x) => x.id === beforeId) : R.endIndexOf(r, parentId);
				try {
					commit(R.addBlock(r, b, index < 0 ? undefined : index));
					focusBlock(b.id);
				} catch {
					toast(`A report holds at most ${R.MAX_BLOCKS} sections`);
				}
			},
		})), { label: 'Add a section' });
	});
	return h('div', { class: `addbar ${top ? 'addbar-top' : ''}`, dataset: { parent: parentId || '', before: beforeId || '' } }, h('span', { class: 'addbar-line', 'aria-hidden': 'true' }), btn, h('span', { class: 'addbar-line', 'aria-hidden': 'true' }));
}

/** Focus a block that was just added: its first control, else its title. */
function focusBlock(id) {
	const sec = () => dom.blocks.querySelector(`.block[data-id="${CSS.escape(id)}"]`);
	const first = (sel) => () => {
		const s = sec();
		return s ? [...s.querySelectorAll(sel)].find((n) => !n.disabled && n.getClientRects().length) : null;
	};
	const a = document.activeElement;
	if (a && a !== document.body) a.blur();
	keepFocus(first('.block-controls button, .block-controls select, .block-controls input'), first('button, select, input, textarea, [tabindex="0"]'), first('.block-title .edit'))();
}

function chromeMenu(btn, id) {
	const r = state.report;
	const i = r.blocks.findIndex((b) => b.id === id);
	const v = views.get(id);
	const own = v && v.view.menuItems ? v.view.menuItems() : [];
	// Focus stays on this block's options button; if the block went, on the next block's (else the add bar).
	const near = () => {
		const s = dom.blocks.querySelector(`.block[data-id="${CSS.escape(id)}"] .block-more`);
		if (s) return s;
		const ids = state.report.blocks.map((b) => b.id);
		const other = ids[Math.min(i, ids.length - 1)];
		return other ? dom.blocks.querySelector(`.block[data-id="${CSS.escape(other)}"] .block-more`) : dom.blocks.querySelector('.addbar-b');
	};
	const after = (fn) => () => { const restore = keepFocus(near); fn(); restore(); };
	const me = r.blocks[i];
	const sibs = R.childrenOf(r, me ? me.parent : null);
	const k = sibs.findIndex((b) => b.id === id);
	W.menu(btn, [
		...own,
		...(own.length ? ['sep'] : []),
		{ label: 'Duplicate', icon: 'copy', onSelect: after(() => { try { commit(R.duplicateBlock(state.report, id)); } catch { toast(`A report holds at most ${R.MAX_BLOCKS} sections`); } }) },
		{ label: 'Move up', icon: 'up', disabled: k <= 0, onSelect: after(() => commit(R.moveSibling(state.report, id, -1))) },
		{ label: 'Move down', icon: 'down', disabled: k >= sibs.length - 1, onSelect: after(() => commit(R.moveSibling(state.report, id, 1))) },
		{ label: me && me.parent ? 'Move out of this section' : 'Move into the section above', icon: 'section',
			disabled: !(me && me.parent) && !(k > 0 && sibs[k - 1].type === 'section'),
			onSelect: after(() => {
				const rr = state.report;
				if (me.parent) {
					// Out: just after the section it was in.
					const par = rr.blocks.find((b) => b.id === me.parent);
					const moved = R.patchBlock(rr, id, { parent: par ? par.parent : null });
					commit(R.moveBlock(moved, id, R.endIndexOf(moved, me.parent) - R.subtreeIds(moved, id).size));
				} else {
					const target = sibs[k - 1].id;
					const moved = R.patchBlock(rr, id, { parent: target });
					commit(R.moveBlock(moved, id, R.endIndexOf(moved, target) - R.subtreeIds(moved, id).size));
				}
			}) },
		{ label: me && me.type === 'section' ? 'Remove (with what is inside)' : 'Remove', icon: 'trash', onSelect: after(() => removeBlockWithUndo(id)) },
	], { label: 'Section options' });
}

function removeBlockWithUndo(id) {
	commit(R.removeBlock(state.report, id));
	toast('Section removed', { actions: [{ label: 'Undo', onClick: undo }] });
}

function renderBlocks() {
	const r = state.report;
	const keep = new Map(r.blocks.map((b) => [b.id, b]));
	for (const [id, v] of views) {
		if (!keep.has(id) || v.type !== keep.get(id).type) {
			v.view.destroy();
			v.ctx.dispose();
			v.section.remove();
			views.delete(id);
		}
	}
	if (r.runs.length === 0) return;
	// Make or update every block's view (flat), then place them, each in its own section's body (sections nest).
	for (const b of r.blocks) {
		let v = views.get(b.id);
		if (!v) {
			const c = scopedCtx();
			let view;
			try {
				view = createBlockView(c, b);
			} catch (e) {
				console.error(e);
				view = { el: h('p', { class: 'muted' }, 'This section could not be shown.'), update() {}, destroy() {} };
			}
			const more = h('button', { type: 'button', class: 'ib block-more', 'aria-label': 'Section options', title: 'Section options: move, duplicate, remove', 'aria-haspopup': 'menu' }, icon('more'));
			more.addEventListener('click', () => chromeMenu(more, b.id));
			const section = h('section', { class: `block block-${b.type}`, dataset: { id: b.id, type: b.type } }, view.el, more);
			v = { view, section, ctx: c, type: b.type, block: b };
			views.set(b.id, v);
		} else if (v.block !== b) {
			v.block = b;
			try {
				v.view.update(b);
			} catch (e) {
				console.error(e);
			}
		}
	}
	if (dom.timelineHost.parentNode !== dom.foot) dom.foot.append(dom.timelineHost);
	placeChildren(dom.blocks, null);
	placeMap();
	renderEndnotes();
}

/** Blocks in reading order (sections and what they hold). */
function readingOrder(r) {
	const out = [];
	const visit = (parent) => {
		for (const b of R.childrenOf(r, parent)) {
			out.push(b);
			if (b.type === 'section') visit(b.id);
		}
	};
	visit(null);
	return out;
}

/**
 * The time map belongs to the first chart (and any charts straight after it, which follow the same zoom). When
 * anything else comes after them it sits directly under them; otherwise it stays at the foot of the window. Hidden
 * when the report turns it off (its × button, or a chart's Show menu).
 */
function placeMap() {
	const r = state.report;
	const order = readingOrder(r);
	const i = order.findIndex((b) => b.type === 'chart');
	const show = i >= 0 && r.map !== false;
	dom.timelineHost.hidden = !show;
	let j = i;
	while (i >= 0 && j + 1 < order.length && order[j + 1].type === 'chart') j++;
	const after = i >= 0 && j + 1 < order.length ? views.get(order[j].id) : null;
	if (show && after) {
		if (after.section.nextSibling !== dom.timelineHost) after.section.after(dom.timelineHost);
		dom.timelineHost.classList.add('is-inline');
	} else {
		if (dom.timelineHost.parentNode !== dom.foot) dom.foot.append(dom.timelineHost);
		dom.timelineHost.classList.remove('is-inline');
	}
	if (show) timeline.update();
}

/** References from every Text section, numbered in reading order, as a list at the end of the report. */
async function renderEndnotes() {
	const el = dom.endnotes;
	const { numberNotes, notesInOrder } = await import('../core/footnotes.js');
	const { inline, jumpTo } = await import('./blocks/note.js');
	const notes = numberNotes(notesInOrder(state.report));
	clear(el);
	el.hidden = !notes.list.length || state.report.runs.length === 0;
	if (el.hidden) return;
	const ol = h('ol', { class: 'endnotes-l' });
	for (const it of notes.list) {
		const back = h('a', { href: '#', class: 'fn-back', title: 'Back to the text', 'aria-label': `Back to reference ${it.n}`,
			onclick: (e) => {
				e.preventDefault();
				const a = dom.blocks.querySelector(`.fn-ref a[data-n="${it.n}"]`);
				if (a) { a.id = a.id || `dsp-fnref-${it.n}`; jumpTo(a.id); }
			} }, '↩');
		const body = it.missing
			? [h('span', { class: 'muted' }, `No text yet: add a line “[^${it.label}]: its text” to a Text section.`)]
			: inline(it.text).map((n) => (n instanceof Node ? n : document.createTextNode(n)));
		ol.append(h('li', { id: `dsp-fn-${it.n}`, value: String(it.n) }, ...body, ' ', back));
	}
	el.append(h('h2', { id: 'endnotes-h', class: 'endnotes-h' }, 'References'), ol);
}

/** Put a container's children (with a [+] before each, one at the end, and one at the very top) in order. */
function placeChildren(host, parentId) {
	const r = state.report;
	const kids = R.childrenOf(r, parentId);
	const order = [];
	kids.forEach((b, i) => {
		order.push(addBar(parentId, b.id, { top: !parentId && i === 0 }), views.get(b.id).section);
		if (b.type === 'section' && views.get(b.id).view.body) placeChildren(views.get(b.id).view.body, b.id);
	});
	order.push(addBar(parentId, null));
	// Re-place in order, touching the DOM only where it differs (keeps focus inside blocks).
	for (const n of [...host.children]) if (n.classList.contains('addbar')) n.remove();
	let prevNode = null;
	for (const n of order) {
		const want = prevNode ? prevNode.nextSibling : host.firstChild;
		if (want !== n) host.insertBefore(n, want);
		prevNode = n;
	}
}

// ---------- readout (phone) ----------

function renderReadout(data) {
	const el = dom.readout;
	if (!data) {
		el.hidden = true;
		return;
	}
	el.hidden = false;
	W.clear(el);
	el.append(h('span', { class: 'ro-head' }, data.head));
	for (const r of data.rows) {
		el.append(h('span', { class: 'ro-row' },
			h('span', { class: 'stroke', style: { background: r.colour } }),
			h('b', null, r.value === '–' ? 'no value' : r.value), ' ', h('span', { class: 'ro-name' }, r.name)));
	}
}

// ---------- theme ----------

let themeOverride = null;

function currentTheme() {
	if (themeOverride) return themeOverride;
	try {
		return localStorage.getItem(THEME_KEY) || 'auto';
	} catch {
		return 'auto';
	}
}

function applyTheme() {
	const t = currentTheme();
	if (t === 'auto') delete document.documentElement.dataset.theme;
	else document.documentElement.dataset.theme = t;
	W.clear(dom.theme);
	const label = { auto: 'Theme: follows the system', light: 'Theme: light', dark: 'Theme: dark' }[t];
	dom.theme.append(icon(t === 'auto' ? 'auto' : t === 'light' ? 'sun' : 'moon'));
	dom.theme.setAttribute('aria-label', label);
	dom.theme.title = label;
	colourCache = null;
	resolveColours();
	const dark = isDark();
	emit('theme', { dark });
}

function isDark() {
	const c = tokenColour('bg');
	const m = /(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(c);
	return m ? (+m[1] + +m[2] + +m[3]) / 3 < 128 : false;
}

function cycleTheme() {
	const next = { auto: 'light', light: 'dark', dark: 'auto' }[currentTheme()];
	try {
		localStorage.setItem(THEME_KEY, next);
	} catch {
		// Session-only theme.
	}
	applyTheme();
}

// ---------- keyboard ----------

function editable(t) {
	return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

function onKey(e) {
	const mod = e.ctrlKey || e.metaKey;
	if (!mod || editable(e.target)) return;
	const k = e.key.toLowerCase();
	if (k === 'z' && !e.shiftKey) { e.preventDefault(); flash(dom.undo); undo(); }
	else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); flash(dom.redo); redo(); }
}

// ---------- server mode: who is signed in, and their public name ----------

/** GET /api/dsp/me -> ctx.me, or 'sign_in' (401) / 'error'. */
async function fetchMe() {
	let res;
	try {
		res = await fetch(config.meUrl, { credentials: 'same-origin' });
	} catch {
		return 'error';
	}
	if (res.status === 401) return 'sign_in';
	if (!res.ok) return 'error';
	try {
		const d = await res.json();
		if (!d || typeof d.id !== 'string') return 'error';
		return { id: d.id, name: typeof d.name === 'string' && d.name ? d.name : null, admin: !!d.admin, canUpload: !!(d.admin || d.student), guest: !!d.guest };
	} catch {
		return 'error';
	}
}

/** A page with one message instead of the lab (not signed in, or the server could not be reached). */
function bootMessage(title, text, retry) {
	const box = h('div', { class: 'signin', role: 'main' }, h('h1', null, title), h('p', null, text));
	if (retry) box.append(h('button', { type: 'button', class: 'btn btn-primary', onclick: () => location.reload() }, 'Try again'));
	document.body.append(box);
}

let nameAsk = null;

/** Ask for the name others will see (2 to 24 letters, digits, spaces, hyphens, underscores); resolves to it, or null. */
function askName() {
	if (nameAsk) return nameAsk;
	nameAsk = new Promise((resolve) => {
		const input = h('input', { type: 'text', class: 'inp', id: 'nm-name', maxlength: 24, autocomplete: 'nickname', spellcheck: 'false', 'aria-describedby': 'nm-msg' });
		const msg = h('p', { class: 'ls-msg', id: 'nm-msg', 'aria-live': 'polite' }, '2 to 24 letters, digits, spaces, hyphens or underscores');
		const ok = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Save name');
		let done = null;
		const form = h('form', { class: 'ls-form', novalidate: true },
			h('label', { class: 'field', for: 'nm-name' }, 'Your name'), input, msg,
			h('div', { class: 'ls-actions' }, h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => dlg.close() }, 'Cancel'), ok));
		const dlg = W.dialog('Choose the name others will see', form, { cls: 'ls-dlg', onClose: () => { nameAsk = null; resolve(done); } });
		form.addEventListener('submit', async (e) => {
			e.preventDefault();
			const c = R.cleanName(input.value);
			if (!c) {
				msg.textContent = 'Use 2 to 24 letters, digits, spaces, hyphens or underscores';
				msg.className = 'ls-msg is-bad';
				input.setAttribute('aria-invalid', 'true');
				input.focus();
				return;
			}
			ok.disabled = true;
			try {
				done = await store.setName(c.name);
				if (state.me) state.me.name = done;
				dlg.close();
			} catch (err) {
				msg.textContent = err && err.code === 'name_taken' ? 'That name is taken; choose another' : (err && err.message) || 'Could not save the name';
				msg.className = 'ls-msg is-bad';
				input.setAttribute('aria-invalid', 'true');
				ok.disabled = false;
				input.focus();
			}
		});
		input.focus();
	});
	return nameAsk;
}

// ---------- start ----------

/** The report an address asks for: a share link (#r=), new runs (?add=), or null. Cleans the address. */
async function reportFromAddress() {
	const m = /[#&]r=([^&]+)/.exec(location.hash);
	if (m) {
		const report = R.decodeShare(m[1]);
		window.history.replaceState(null, '', location.pathname + location.search);
		if (!report) toast('That link could not be read');
		return report ? { report, from: 'link' } : null;
	}
	const ids = config.addInUrl();
	if (!new URLSearchParams(location.search).has('add')) return null;
	window.history.replaceState(null, '', config.urlWithoutAdd());
	if (!ids.length) return null;
	// Unknown ids are left out: the experiment list says which exist.
	let known = null;
	try {
		state.catalogue = await source.catalogue();
		state.catalogueState = 'ready';
		known = new Set(state.catalogue.map((e) => e.id));
	} catch {
		known = null;
	}
	let report = R.newReport();
	for (const id of ids) {
		if (known && !known.has(id)) continue;
		try {
			report = R.addRun(report, id, exampleGroups[id] ? { group: exampleGroups[id] } : {});
		} catch {
			break;
		}
	}
	if (!report.runs.length) {
		toast('Those experiments were not found');
		return null;
	}
	return { report: withNumbers(report), from: 'add' };
}

/**
 * /DSP/<EXPERIMENT> (config.exp): a new report holding that experiment, with the default chart (its OD lines), or null
 * when a saved report is named in the address or the experiment is not in the list.
 */
async function reportForExperiment() {
	if (!config.exp || config.nameInUrl()) return null;
	try {
		state.catalogue = await source.catalogue();
		state.catalogueState = 'ready';
	} catch {
		return null;
	}
	const hit = state.catalogue.find((e) => e.slug === config.exp) || state.catalogue.find((e) => String(e.id).split('/').pop() === config.exp);
	if (!hit) {
		toast(`No experiment called ${config.exp.toUpperCase()}; pick one here`);
		window.history.replaceState(null, '', config.homeUrl || location.pathname);
		return null;
	}
	return { report: R.addRun(R.newReport(), hit.id, exampleGroups[hit.id] ? { group: exampleGroups[hit.id] } : {}), from: 'exp' };
}

async function start() {
	state.mode = config.mode;
	if (config.mode === 'api') {
		const me = await fetchMe();
		if (me === 'error') return bootMessage('The lab could not start', 'The server could not be reached.', true);
		// Not signed in: the same page, read-only until Log in (asked for on Save, Fork or adding photos).
		state.me = me === 'sign_in' ? null : me;
	}
	source = createSource({ base: config.dataBase, extraIndex: config.extraIndex, idb: openIdbKv('dsp-lab-imports') });
	store = config.mode === 'api'
		? createStore({ mode: 'api', apiBase: config.apiBase, nameUrl: config.nameUrl, me: state.me, onNeedName: askName })
		: createStore({ mode: 'local' });
	await loadBlockModules();
	await import('./lane-events.js');
	buildShell();
	renderAccount(dom.account, state.me, { mode: state.mode });
	document.addEventListener('keydown', onKey);
	// Signed out, everything can be looked at; the Log in dialog opens when someone saves, forks or adds photos.
	// Just signed up (or signed in without a public name): ask for the name others will see, once.
	if (state.mode === 'api' && state.me && !state.me.guest && !state.me.name && new URLSearchParams(location.search).has('signup')) {
		const p = new URLSearchParams(location.search);
		p.delete('signup');
		window.history.replaceState(null, '', location.pathname + (p.toString() ? '?' + p : '') + location.hash);
		askName().then(() => renderAccount(dom.account, state.me, { mode: state.mode }));
	}
	window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());

	const asked = (await reportFromAddress()) || (await reportForExperiment());
	const draft = readDraft();
	const hasDraft = !!(draft && draft.runs.length);
	let report = asked ? asked.report : null;
	let from = asked ? asked.from : '';
	// A named report (?name= or /DSP/reports/<name>) is opened by save.js; the draft is not offered then.
	// ?new (the logo): the experiment chooser, a blank report; the draft is kept, and offered.
	const fresh = new URLSearchParams(location.search).has('new');
	if (fresh) {
		const p = new URLSearchParams(location.search);
		p.delete('new');
		window.history.replaceState(null, '', location.pathname + (p.toString() ? '?' + p : '') + location.hash);
	}
	if (!report && !config.nameInUrl() && !config.exp && hasDraft && !fresh) {
		report = draft;
		from = 'draft';
	}
	state.report = report || R.newReport();
	// Until the person edits it, the opening report is not autosaved over the draft (a link must not wipe their work).
	draftHold = from === 'draft' ? null : draftSnap(state.report);
	undoStack.push(state.report);
	ensureLoaded();
	afterChange(state.report);
	if (from === 'draft') {
		toast('Your last draft is back', { actions: [{ label: 'Start new', onClick: () => commit(R.newReport()) }] });
	} else if (fresh && hasDraft) {
		toast('You have an unsaved draft', { actions: [{ label: 'Open it', onClick: () => ctx.load(draft) }], ms: 10000 });
	} else if ((from === 'link' || from === 'add' || from === 'exp') && hasDraft && draftSnap(draft) !== draftSnap(state.report)) {
		toast('You have an unsaved draft', { actions: [{ label: 'Open it', onClick: () => ctx.load(draft) }], ms: 10000 });
	}
	for (const name of EXTRA_MODULES) {
		try {
			const mod = await import(`./${name}.js`);
			if (mod.install) mod.install(ctx);
		} catch (e) {
			console.warn(`Module ${name} failed to load`, e);
		}
	}
	if (state.catalogueState === 'ready') emit('catalogue', state.catalogue);
	else ctx.refreshCatalogue().catch(() => {});
	window.__lab = { state, ctx, get undoStack() { return undoStack; } };
}

start().catch((e) => {
	console.error(e);
	document.body.append(h('p', { class: 'fatal' }, 'The lab could not start. Reload the page to try again.'));
});
