// Numbers block: one row per visible run with interval strips on a scale shared down each column, a group table when
// runs carry replicate groups, a short reading from explain.js, and the measure card renderer for every chart.
//
// Statistics always use the raw series (stats.js does its own cleaning), never the chart's display smoothing.
// Times: the window is resolved in aligned seconds, then converted to each run's own seconds with ctx.offsetS().
// Results are cached per (run, metric, window) and computed one run per idle slot, so zooming never blocks the page.

import { registerBlock } from './index.js';
import * as S from '../../core/series.js';
import { csvRow, tsvRow } from '../../core/csv-out.js';
import { statsWindow } from '../../core/stats-window.js';
import { growth, summary, compareTwo, compareGroups, holm, tInv, mad, MIN_SPAN_H } from '../../core/stats.js';
import { explainGrowth, explainCompareTwo, explainGroups, methodNote, verdictReasonShort, fmt as F } from '../../core/explain.js';
import { h, clear, segmented, download, menu } from '../widgets.js';

const DASH = '–';
const ORDER = ['mu', 'doubling', 'lag', 't2x', 'max', 'change', 'auc'];
const MEASURES = {
	mu: { label: 'Fastest growth', unit: 'per hour', words: 'fastest growth rate' },
	doubling: { label: 'Doubling time', unit: 'h', words: 'doubling time' },
	lag: { label: 'Lag before growth', unit: 'h', words: 'lag' },
	t2x: { label: 'Time to double from start', unit: 'h', words: 'time to double from the start' },
	max: { label: 'Highest OD', unit: 'a.u.', words: 'highest OD' },
	change: { label: 'Change', unit: '%', words: 'change in OD' },
	auc: { label: 'Area under curve', unit: 'OD·h', words: 'area under the curve' },
};
const GROWTH_ONLY = ['mu', 'doubling', 'lag'];
const LAG_REASON = {
	no_growth: 'no growth found',
	too_little_data: 'too little data',
	baseline_below_detection: 'the starting OD is too low to read',
	already_growing: 'it was already growing when recording began',
	baseline_falling: 'OD was falling at the start',
	inconsistent: 'the curve does not give a reliable value',
	none_detectable: 'no lag: fast growth from the start',
};
// The short reason shown under the dash when lag cannot be worked out.
const LAG_SHORT = {
	baseline_below_detection: 'start too low to read',
	already_growing: 'already growing at the start',
	baseline_falling: 'OD dipped at the start',
	inconsistent: 'curve too uneven',
	none_detectable: 'grew from the start',
};

registerBlock('stats', { label: 'Numbers', icon: 'numbers', create });

let reasonSeq = 0;

/** Page hook (app.js EXTRA_MODULES): the measure card on every chart uses this module's numbers. */
export function install(ctx) {
	ctx.measure.setRenderer(renderMeasure);
}

// ---------- cache (per run object, so a reloaded run starts fresh) ----------

const cache = new WeakMap();
function cacheGet(run, key) {
	const m = cache.get(run);
	return m ? m.get(key) : undefined;
}
function cacheSet(run, key, val) {
	let m = cache.get(run);
	if (!m) cache.set(run, (m = new Map()));
	m.set(key, val);
	if (m.size > 60) m.delete(m.keys().next().value);
}

const idle = (fn) => (window.requestIdleCallback ? window.requestIdleCallback(fn, { timeout: 120 }) : setTimeout(fn, 0));
const ok = (x) => typeof x === 'number' && Number.isFinite(x);

/** The metric the block computes on: its own when any run has it, else od90 or the first OD key. */
function resolveMetric(runs, metric) {
	if (!runs.length || runs.some((r) => S.seriesOf(r.run, metric))) return metric;
	if (runs.some((r) => S.seriesOf(r.run, 'od90'))) return 'od90';
	for (const r of runs) {
		const od = S.seriesKeys(r.run).find((k) => k.startsWith('od'));
		if (od) return od;
	}
	return S.seriesKeys(runs[0].run)[0] || metric;
}

const isOd = (k) => /^od\d/.test(k);

// ---------- cells ----------

function verdictText(g) {
	// Say what happened, not a judgement: the reason line under the cell gives the numbers.
	if (g.verdict === 'decline') return 'Fell';
	if (g.verdict === 'none') return g.foldMax >= 1.1 ? 'Small rise' : 'No clear rise';
	if (g.verdict === 'unclear') return g.foldMax < 1.5 ? 'Small rise' : 'Unclear';
	return 'Not enough data';
}

function verdictReason(g, name) {
	if (!g || g.verdict === 'insufficient') return 'At least 1 hour of readings is needed in the window.';
	return explainGrowth(g, name).slice(0, 2).join(' ');
}

const hrs = (v) => F.sig(v, 3);

const NUM_TEXT = /^(\+?)(\u2212?)(\d+)(?:\.(\d+))?(\D*)$/;

/**
 * One decimal format per column: every number in the column gets the same decimals (the typical value's, enough
 * that none reads as 0, at most 4), so the decimal points line up. Rewrites cell.text in place.
 */
export function evenDecimals(cells) {
	const nums = cells.filter((c) => c && c.kind === 'num' && ok(c.v) && NUM_TEXT.test(c.text));
	if (nums.length < 2) return;
	// The typical value's own precision, raised only so that no value reads as 0; at most 4 decimals.
	const own = nums.map((c) => (NUM_TEXT.exec(c.text)[4] || '').length).sort((x, y) => x - y);
	const least = Math.max(...nums.map((c) => (c.v === 0 ? 0 : Math.max(0, -Math.floor(Math.log10(Math.abs(c.v)))))));
	const d = Math.min(4, Math.max(own[(own.length - 1) >> 1], least));
	for (const c of nums) {
		const [, plus, , , , tail] = NUM_TEXT.exec(c.text);
		const s = Math.abs(c.v).toFixed(d);
		const neg = c.v < 0 && /[1-9]/.test(s);
		c.text = `${plus}${neg ? '\u2212' : ''}${s}${tail}`;
	}
}

/** One table cell from a growth result: { kind: 'num'|'verdict'|'dash', v, lo, hi, text, sub, sr, reason, alt }. */
function growthCell(g, m, name, verdictCol) {
	const grew = g && g.verdict === 'growth';
	if (GROWTH_ONLY.includes(m) && !grew) {
		if (m === verdictCol) return { kind: 'verdict', text: verdictText(g || { verdict: 'insufficient' }), sub: verdictReasonShort(g), reason: verdictReason(g, name), verdict: g ? g.verdict : 'insufficient' };
		return { kind: 'dash', text: DASH, reason: g && g.verdict !== 'insufficient' ? 'No sustained rise found, so no value.' : 'Not enough data in the window.' };
	}
	if (!g || g.verdict === 'insufficient') return { kind: 'dash', text: DASH, reason: 'Not enough data in the window.' };
	if (m === 'mu') {
		const r = F.range(g.mu.value, g.mu.lo, g.mu.hi);
		return { kind: 'num', v: g.mu.value, lo: g.mu.lo, hi: g.mu.hi, text: F.sig(g.mu.value, 3), sr: `per hour, 95% range ${r.lo} to ${r.hi}` };
	}
	if (m === 'doubling') {
		const d = g.doubling;
		if (!d || !ok(d.value)) return { kind: 'dash', text: DASH, reason: 'No doubling time without a growth rate.' };
		const sr = ok(d.lo) && ok(d.hi) ? `hours, 95% range ${hrs(d.lo)} to ${hrs(d.hi)}` : 'hours';
		return { kind: 'num', v: d.value, lo: ok(d.lo) ? d.lo : null, hi: ok(d.hi) ? d.hi : null, text: hrs(d.value), sr };
	}
	if (m === 'lag') {
		const l = g.lag || {};
		if (ok(l.value)) {
			const sr = ok(l.lo) && ok(l.hi) ? `hours, 95% range ${hrs(Math.max(0, l.lo))} to ${hrs(l.hi)}` : 'hours';
			return { kind: 'num', v: l.value, lo: ok(l.lo) ? Math.max(0, l.lo) : null, hi: ok(l.hi) ? l.hi : null, text: hrs(l.value), sr };
		}
		// Never a stand-in value here: the lag column only ever holds a lag.
		const why = LAG_REASON[l.reason] || 'it could not be worked out';
		return { kind: 'dash', text: DASH, sub: LAG_SHORT[l.reason] || 'could not be worked out', reason: `No lag value: ${why}.` };
	}
	if (m === 't2x') {
		const t2 = g.timeTo2x;
		if (t2 && ok(t2.value)) return { kind: 'num', v: t2.value, text: hrs(t2.value), sr: 'hours for OD to double from its starting level' };
		return { kind: 'dash', text: DASH, reason: t2 && t2.reason === 'baseline_below_detection' ? 'The starting OD is too low to read.' : 'OD never doubled from its starting level in this window.' };
	}
	if (m === 'max') {
		if (!ok(g.max.value)) return { kind: 'dash', text: DASH, reason: 'No readings.' };
		const at = ok(g.max.tS) && ok(g.tStartS) ? ` at ${F.at((g.max.tS - g.tStartS) / 3600)} into the window` : '';
		const spiky = ok(g.max.raw) && g.max.value > 0 && g.max.raw > 1.1 * g.max.value;
		return { kind: 'num', v: g.max.value, text: F.sig(g.max.value, 3), sr: `OD${at}`, sub: spiky ? 'spikes removed' : null,
			reason: spiky ? `The highest single reading was ${F.od(g.max.raw)}; brief spikes (often bubbles) are removed first.` : null };
	}
	if (m === 'change') {
		const c = g.change;
		if (!c || !ok(c.pct)) return { kind: 'dash', text: DASH, reason: 'No starting level to compare with.' };
		return { kind: 'num', v: c.pct, text: `${c.pct > 0 ? '+' : ''}${F.pct(c.pct)}`, sr: `from ${F.od(c.start)} to ${F.od(c.end)}` };
	}
	if (m === 'auc') {
		if (!ok(g.auc)) return { kind: 'dash', text: DASH, reason: 'No readings.' };
		return { kind: 'num', v: g.auc, text: F.sig(g.auc, 2), sr: 'OD hours' };
	}
	return { kind: 'dash', text: DASH };
}

// Window summary columns (growth rate, temperature, or any non-OD series).
const SUMMARY_COLS = [
	{ key: 'mean', label: 'Mean' },
	{ key: 'sd', label: 'Spread (SD)' },
	{ key: 'min', label: 'Lowest' },
	{ key: 'max', label: 'Highest' },
	{ key: 'slope', label: 'Slope', perHour: true },
];

function summaryCell(s, key) {
	if (!s || s.mean === null) return { kind: 'dash', text: DASH, reason: 'Fewer than 10 bins of readings in the window.' };
	if (key === 'mean') {
		const ci = s.meanCi;
		const r = ci ? F.range(s.mean, ci.lo, ci.hi) : { v: F.sig(s.mean, 3) };
		return { kind: 'num', v: s.mean, lo: ci ? ci.lo : null, hi: ci ? ci.hi : null, text: r.v, sr: ci ? `95% range ${r.lo} to ${r.hi}` : '' };
	}
	if (key === 'slope') {
		const sl = s.slope;
		if (!sl || !ok(sl.value)) return { kind: 'dash', text: DASH, reason: 'No slope.' };
		const r = F.range(sl.value, sl.lo, sl.hi);
		return { kind: 'num', v: sl.value, lo: sl.lo, hi: sl.hi, text: `${sl.value > 0 ? '+' : ''}${r.v}`, sr: `per hour, 95% range ${r.lo} to ${r.hi}` };
	}
	const v = s[key];
	return ok(v) ? { kind: 'num', v, text: F.sig(v, 3) } : { kind: 'dash', text: DASH };
}

// ---------- strips ----------

function domainOf(cells) {
	let lo = Infinity;
	let hi = -Infinity;
	for (const c of cells) {
		if (!c || c.kind !== 'num') continue;
		for (const x of [c.v, c.lo, c.hi, ...(c.dots || []).map((d) => d.v)]) if (ok(x)) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
	}
	if (!Number.isFinite(lo)) return null;
	if (hi - lo < 1e-12) {
		const p = Math.abs(lo) * 0.1 || 1;
		return [lo - p, hi + p];
	}
	const p = (hi - lo) * 0.06;
	return [lo - p, hi + p];
}

const STRIP_W = 90;
function strip(c, dom, colour) {
	if (!dom || c.kind !== 'num') return null;
	const x = (v) => 4 + ((v - dom[0]) / (dom[1] - dom[0])) * (STRIP_W - 8);
	const svg = h('svg:svg', { class: 'st-strip', width: STRIP_W, height: 16, viewBox: `0 0 ${STRIP_W} 16`, 'aria-hidden': 'true', focusable: 'false' });
	svg.append(h('svg:line', { class: 'st-axis', x1: 2, y1: 8, x2: STRIP_W - 2, y2: 8 }));
	const lo = ok(c.lo) ? c.lo : null;
	const hi = ok(c.hi) ? c.hi : null;
	if (lo !== null || hi !== null) {
		const a = x(lo !== null ? lo : c.v);
		const b = x(hi !== null ? hi : dom[1]);
		svg.append(h('svg:line', { class: 'st-whisk', x1: a, y1: 8, x2: b, y2: 8 }));
		if (lo !== null) svg.append(h('svg:line', { class: 'st-whisk', x1: a, y1: 4.5, x2: a, y2: 11.5 }));
		if (hi !== null) svg.append(h('svg:line', { class: 'st-whisk', x1: b, y1: 4.5, x2: b, y2: 11.5 }));
	}
	for (const d of c.dots || []) {
		svg.append(h('svg:circle', { class: 'st-member', cx: x(d.v), cy: 8, r: 2.6, style: { fill: d.colour } }));
	}
	svg.append(h('svg:circle', { class: `st-dot ${c.alt ? 'is-alt' : ''}`, cx: x(c.v), cy: 8, r: 4, style: colour ? { fill: c.alt ? 'var(--bg)' : colour, stroke: c.alt ? colour : null } : null }));
	return svg;
}

// ---------- the block ----------

function create(ctx, block0) {
	let block = block0;
	let results = new Map(); // runId -> { win, res, metric, mode }
	let gen = 0;
	let timer = 0;
	let compareKey = null;
	let lastCols = [];
	let lastRows = [];
	let fitRun = null;
	install(ctx);

	const metricSel = h('select', { class: 'sel', 'aria-label': 'Measure', title: 'Measure' });
	metricSel.addEventListener('change', () => ctx.patchBlock(block.id, { metric: metricSel.value }));
	const winSeg = segmented([{ value: 'view', label: 'What you see' }, { value: 'all', label: 'Whole run' }], 'view',
		(v) => ctx.patchBlock(block.id, { window: v }), { label: 'Window', cls: 'seg-sm' });
	const spanText = h('span', { class: 'st-span-t' });
	const spanChip = h('span', { class: 'st-span', hidden: true }, spanText,
		h('button', { type: 'button', class: 'ib ib-sm', 'aria-label': 'Clear the fixed span', title: 'Clear the fixed span', onclick: () => ctx.patchBlock(block.id, { window: 'view' }) }, ctx.widgets.icon('close', 14)));
	const colsBtn = h('button', { type: 'button', class: 'btn btn-sm btn-quiet', 'aria-haspopup': 'menu', title: 'Choose columns' }, 'Columns');
	colsBtn.addEventListener('click', () => openColumns());
	const head = ctx.ui.header(block, { title: block.title, placeholder: 'Numbers', controls: [metricSel, winSeg.el, spanChip, colsBtn] });
	const body = h('div', { class: 'st-body' });
	const tip = h('div', { class: 'st-tip', role: 'tooltip', hidden: true, id: `st-tip-${block.id}` });
	const el = h('div', { class: 'st' }, head, body, tip);
	// Escape hides the reason tooltip wherever focus or the pointer is.
	const onEscTip = (e) => { if (e.key === 'Escape' && !tip.hidden) tip.hidden = true; };
	document.addEventListener('keydown', onEscTip);

	// ----- header -----
	function metricOptions() {
		const keys = new Set();
		for (const ref of ctx.report().runs) {
			const run = ctx.run(ref.id);
			if (run) for (const k of S.seriesKeys(run)) keys.add(k);
		}
		const list = [...keys];
		const out = list.filter(isOd).map((k) => [k, S.metricLabel(k).label]);
		for (const k of list) if (!isOd(k)) out.push([k, S.metricLabel(k).label]);
		return out;
	}

	function metricNow() {
		return resolveMetric(ctx.visibleRuns(), block.metric);
	}

	function renderHeader() {
		const opts = metricOptions();
		const sig = JSON.stringify(opts);
		if (metricSel.dataset.sig !== sig) {
			clear(metricSel);
			for (const [k, label] of opts) metricSel.append(h('option', { value: k }, label));
			metricSel.dataset.sig = sig;
		}
		const m = metricNow();
		metricSel.value = opts.some(([k]) => k === m) ? m : opts.length ? opts[0][0] : '';
		metricSel.hidden = opts.length < 2;
		const fixed = Array.isArray(block.window);
		winSeg.set(fixed ? 'span' : block.window);
		spanChip.hidden = !fixed;
		if (fixed) spanText.textContent = `${ctx.fmt.x(block.window[0] * 3600)} to ${ctx.fmt.x(block.window[1] * 3600)}`;
		colsBtn.hidden = !isOd(m);
		head.setTitle(block.title, 'Numbers');
	}

	function openColumns() {
		const on = block.measures;
		menu(colsBtn, ORDER.map((k) => ({
			label: MEASURES[k].label,
			checked: on.includes(k),
			disabled: on.length === 1 && on.includes(k),
			onSelect: () => {
				const next = on.includes(k) ? on.filter((x) => x !== k) : ORDER.filter((x) => x === k || on.includes(x));
				ctx.patchBlock(block.id, { measures: next });
			},
		})), { label: 'Columns' });
	}

	// ----- windows -----
	function windowFor(r, series) {
		const off = ctx.offsetS(r.ref.id);
		const zoomed = block.window === 'view' && ctx.isZoomed();
		return statsWindow(r.run, series, { window: block.window, view: zoomed ? ctx.view() : null, offsetS: ok(off) ? off : r.offsetS, setup: block.setup });
	}

	// ----- computing -----
	function plan() {
		const runs = ctx.visibleRuns();
		const metric = resolveMetric(runs, block.metric);
		const mode = isOd(metric) ? 'growth' : 'summary';
		return runs.map((r) => {
			const series = S.seriesOf(r.run, metric);
			const win = windowFor(r, series);
			const key = `${mode}|${metric}|${ok(win.aS) ? Math.round(win.aS) : '-'}|${ok(win.bS) ? Math.round(win.bS) : '-'}`;
			return { r, series, win, key, metric, mode };
		});
	}

	function compute(j) {
		if (!j.series) return null;
		try {
			if (j.mode === 'growth') {
				const gr = S.seriesOf(j.r.run, 'gr');
				return growth(j.series.t, j.series.v, { aS: j.win.aS, bS: j.win.bS, maskS: S.artefactMask(j.r.run), gr: gr ? { tS: gr.t, v: gr.v } : undefined });
			}
			return summary(j.series.t, j.series.v, j.win.aS, j.win.bS);
		} catch (e) {
			console.warn('stats failed', e);
			return null;
		}
	}

	function recompute() {
		const my = ++gen;
		const jobs = plan();
		const next = new Map();
		const todo = [];
		for (const j of jobs) {
			const c = j.series ? cacheGet(j.r.run, j.key) : null;
			if (c !== undefined || !j.series) next.set(j.r.ref.id, { ...j, res: c === undefined ? null : c });
			else todo.push(j);
		}
		if (!todo.length) {
			results = next;
			el.classList.remove('is-busy');
			render();
			return;
		}
		el.classList.add('is-busy');
		if (!results.size) render(jobs);
		const step = () => {
			if (my !== gen) return;
			const j = todo.shift();
			const res = compute(j);
			cacheSet(j.r.run, j.key, res);
			next.set(j.r.ref.id, { ...j, res });
			if (todo.length) idle(step);
			else {
				results = next;
				el.classList.remove('is-busy');
				render();
			}
		};
		idle(step);
	}

	function soon(ms = 0) {
		clearTimeout(timer);
		timer = setTimeout(recompute, ms);
	}

	// ----- table model -----
	function model() {
		const runs = ctx.visibleRuns();
		const metric = resolveMetric(runs, block.metric);
		const mode = isOd(metric) ? 'growth' : 'summary';
		const unit = S.metricLabel(metric).unit;
		const measures = block.measures.length ? block.measures : ['mu'];
		const verdictCol = GROWTH_ONLY.find((k) => measures.includes(k)) || null;
		const cols = mode === 'growth'
			? measures.map((k) => ({ key: k, label: MEASURES[k].label, unit: MEASURES[k].unit }))
			: SUMMARY_COLS.map((c) => ({ key: c.key, label: c.label, unit: c.perHour ? `${unit} per hour` : unit }));
		const rows = [];
		for (const r of runs) {
			const id = r.ref.id;
			const res = results.get(id);
			const name = ctx.shortName ? ctx.shortName(id) : ctx.nameOf(id);
			const g = res ? res.res : undefined;
			const hasSeries = !!S.seriesOf(r.run, metric);
			const cells = cols.map((c) => {
				if (!hasSeries) return { kind: 'dash', text: DASH, reason: `No ${S.metricLabel(metric).label} in this run.` };
				if (g === undefined) return { kind: 'wait', text: '…' };
				return mode === 'growth' ? growthCell(g, c.key, name, verdictCol) : summaryCell(g, c.key);
			});
			// A run without growth shows its verdict even when no growth column is chosen.
			if (mode === 'growth' && !verdictCol && g && g.verdict !== 'growth' && cells[0]) {
				cells[0] = { ...cells[0], sub: verdictText(g), reason: verdictReason(g, name) };
			}
			rows.push({ id, name, ref: r.ref, run: r.run, res, g, cells, colour: ctx.colourVar(id) });
		}
		return { runs, metric, mode, cols, rows, unit };
	}

	function groupsOf(rows) {
		const by = new Map();
		for (const row of rows) {
			const gname = row.ref.group;
			if (!gname) continue;
			if (!by.has(gname)) by.set(gname, []);
			by.get(gname).push(row);
		}
		const list = [...by.entries()].filter(([, members]) => members.length >= 2).map(([name, members]) => ({ name, members }));
		return list.length >= 2 ? list : [];
	}

	function groupCell(members, ci) {
		const vals = [];
		const dots = [];
		for (const m of members) {
			const c = m.cells[ci];
			if (c && c.kind === 'num' && !c.alt) {
				vals.push(c.v);
				dots.push({ v: c.v, colour: m.colour });
			}
		}
		const n = vals.length;
		if (!n) return { kind: 'dash', text: DASH, reason: 'No run in this group has a value.', n: 0 };
		const mean = vals.reduce((a, b) => a + b, 0) / n;
		let lo = null;
		let hi = null;
		let sd = null;
		if (n >= 2) sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
		if (n >= 3 && ok(sd)) {
			const half = tInv(0.975, n - 1) * sd / Math.sqrt(n);
			lo = mean - half;
			hi = mean + half;
		}
		const r = lo !== null ? F.range(mean, lo, hi) : { v: F.sig(mean, 3) };
	r.v = F.sig(mean, 3);
		const sr = `mean of ${n} run${n === 1 ? '' : 's'}${lo !== null ? `, 95% range ${r.lo} to ${r.hi}` : ''}`;
		return { kind: 'num', v: mean, lo, hi, text: r.v, sr, dots, n, vals, reason: n < 3 ? 'Fewer than 3 runs: no range.' : null };
	}

	// ----- rendering -----
	function hideTip() {
		tip.hidden = true;
	}

	function showTip(target, text) {
		tip.textContent = text;
		tip.hidden = false;
		const br = el.getBoundingClientRect();
		const r = target.getBoundingClientRect();
		const w = tip.offsetWidth;
		const left = Math.max(0, Math.min(br.width - w, r.left - br.left + r.width / 2 - w / 2));
		tip.style.transform = `translate(${left}px, ${r.bottom - br.top + 6}px)`;
	}

	// The button's name is what it shows (the verdict or the number); the reason is its description only.
	function why(c) {
		const rid = `st-r${++reasonSeq}`;
		const b = h('button', { type: 'button', class: `st-why ${c.kind === 'verdict' ? `st-verdict v-${c.verdict}` : ''}`, 'aria-describedby': rid },
			h('span', { class: 'st-v' }, c.text),
			c.sub ? h('span', { class: 'st-sub' }, ` ${c.sub}`) : null,
			c.sr ? h('span', { class: 'sr-only' }, ` ${c.sr}`) : null,
			h('span', { id: rid, class: 'sr-only', hidden: true }, c.reason));
		const on = () => showTip(b, c.reason);
		b.addEventListener('pointerenter', on);
		b.addEventListener('focus', on);
		b.addEventListener('pointerleave', hideTip);
		b.addEventListener('blur', hideTip);
		b.addEventListener('click', () => (tip.hidden ? on() : hideTip()));
		return b;
	}

	function cellEl(c, dom, colour, label) {
		const td = h('td', { class: `st-c st-${c.kind}`, dataset: { label } });
		if (c.kind === 'num') {
			const val = h('span', { class: 'st-val' }, h('span', { class: 'st-v' }, c.text),
				c.sub ? h('span', { class: 'st-sub' }, c.sub) : null,
				c.sr ? h('span', { class: 'sr-only' }, ` ${c.sr}`) : null);
			const inner = c.reason ? why({ ...c, kind: 'num' }) : val;
			td.append(h('span', { class: 'st-cell' }, inner, strip(c, dom, colour)));
		} else if (c.kind === 'wait') {
			td.append(h('span', { class: 'st-cell' }, h('span', { class: 'st-v st-wait' }, c.text)));
		} else {
			// Keep the strip's room so a dash lines up with the numbers above and below it.
			td.append(h('span', { class: 'st-cell' }, c.reason ? why(c) : h('span', { class: 'st-v' }, c.text), dom ? h('span', { class: 'st-strip-gap', 'aria-hidden': 'true' }) : null));
		}
		return td;
	}

	function colHead(col, dom, extra = null) {
		return h('th', { scope: 'col', class: 'st-col' },
			h('span', { class: 'st-h' }, col.label),
			col.unit ? h('span', { class: 'st-u' }, col.unit) : null,
			extra,
			h('span', { class: 'st-scale', 'aria-hidden': 'true' }, dom ? [h('span', null, F.sig(dom[0], 2)), h('span', null, F.sig(dom[1], 2))] : '\u00a0'));
	}

	// Hot column: the strip scale shows in the header while a cell of that column is hovered or focused.
	function wireHot(table) {
		const set = (e, on) => {
			const td = e.target.closest && e.target.closest('td, th.st-col');
			if (!td || !table.contains(td)) return;
			const i = td.cellIndex;
			for (const th of table.querySelectorAll('thead th')) th.classList.toggle('is-hot', on && th.cellIndex === i);
		};
		table.addEventListener('pointerover', (e) => set(e, true));
		table.addEventListener('pointerleave', () => { for (const th of table.querySelectorAll('thead th')) th.classList.remove('is-hot'); });
		table.addEventListener('focusin', (e) => set(e, true));
		table.addEventListener('focusout', () => { for (const th of table.querySelectorAll('thead th')) th.classList.remove('is-hot'); });
	}

	function showFit(row) {
		const g = row && row.g;
		const fit = g && g.verdict === 'growth' && g.mu ? { t0S: g.mu.t0S, t1S: g.mu.t1S, mu: g.mu.value } : null;
		if (fitRun && fitRun !== (row && row.id)) ctx.emit('fit:show', { runId: fitRun, fit: null, blockId: block.id });
		fitRun = row ? row.id : null;
		if (row) ctx.emit('fit:show', { runId: row.id, fit, key: row.res ? row.res.metric : null, blockId: block.id });
		ctx.setHoverRun(row ? row.id : null);
	}

	function runTable(m, groups) {
		const doms = m.cols.map((c, i) => domainOf(m.rows.map((r) => r.cells[i]).concat(m.groupCells ? m.groupCells.map((g) => g[i]) : [])));
		const cap = `${S.metricLabel(m.metric).label}: ${m.mode === 'growth' ? 'growth numbers' : 'summary'} per run, ${windowWords()}`;
		const table = h('table', { class: 'st-table' },
			h('caption', { class: 'sr-only' }, cap),
			h('thead', null, h('tr', null, h('th', { scope: 'col', class: 'st-runh' }, h('span', { class: 'sr-only' }, 'Run')), m.cols.map((c, i) => colHead(c, doms[i])))));
		const tb = h('tbody');
		for (const row of m.rows) {
			const sim = row.run.simulated && !m.allSim ? h('span', { class: 'tag tag-quiet' }, 'Simulated') : null;
			const th = h('th', { scope: 'row', class: 'st-run', tabindex: '0' },
				h('span', { class: 'dot', style: { background: row.colour } }),
				h('span', { class: 'st-name' }, row.name), sim);
			const tr = h('tr', { dataset: { run: row.id } }, th, row.cells.map((c, i) => cellEl(c, doms[i], row.colour, m.cols[i].label)));
			tr.addEventListener('pointerenter', () => showFit(row));
			tr.addEventListener('pointerleave', () => showFit(null));
			tr.addEventListener('focusin', () => showFit(row));
			tr.addEventListener('focusout', (e) => { if (!tr.contains(e.relatedTarget)) showFit(null); });
			tb.append(tr);
		}
		table.append(tb);
		if (groups.length) table.append(groupBody(m, groups, doms));
		wireHot(table);
		return { table, doms };
	}

	// Group means as a second body of the same table, so columns and strip scales line up with the runs above.
	function groupBody(m, groups, doms) {
		const tb = h('tbody', { class: 'st-gbody' },
			h('tr', { class: 'st-ghead' }, h('th', { scope: 'colgroup', colspan: String(m.cols.length + 1) }, 'Groups')));
		groups.forEach((g, gi) => {
			const n = g.members.length;
			tb.append(h('tr', { class: 'st-grow' },
				h('th', { scope: 'row', class: 'st-run' },
					h('span', { class: 'st-gdots', 'aria-hidden': 'true' }, g.members.map((mm) => h('span', { class: 'dot', style: { background: mm.colour } }))),
					h('span', { class: 'st-name' }, g.name), h('span', { class: 'st-n' }, `${n} runs`)),
				m.groupCells[gi].map((c, i) => cellEl(c, doms[i], null, m.cols[i].label))));
		});
		return tb;
	}

	function windowWords() {
		if (Array.isArray(block.window)) return `${ctx.fmt.x(block.window[0] * 3600)} to ${ctx.fmt.x(block.window[1] * 3600)}`;
		if (block.window === 'view' && ctx.isZoomed()) return `${ctx.fmt.x(ctx.view()[0])} to ${ctx.fmt.x(ctx.view()[1])}`;
		return 'whole run';
	}

	// Comparisons between replicate groups for one measure, Holm-adjusted when more than one pair.
	function groupSentences(m, groups, key) {
		const ci = m.cols.findIndex((c) => c.key === key);
		if (ci < 0) return { lines: [] };
		const pairs = [];
		for (let a = 0; a < groups.length; a++) {
			for (let b = a + 1; b < groups.length; b++) {
				const ga = m.groupCells[a][ci];
				const gb = m.groupCells[b][ci];
				const c = compareGroups(ga.vals || [], gb.vals || []);
				const useRatio = c.ratio && ok(c.ratio.lo) && ok(c.ratio.hi);
				pairs.push({ a, b, c, useRatio, p: useRatio ? c.ratio.p : c.welch ? c.welch.p : null });
			}
		}
		const tested = pairs.filter((p) => ok(p.p));
		if (tested.length > 1) {
			const adj = holm(tested.map((p) => p.p));
			tested.forEach((p, i) => {
				p.c = p.useRatio ? { ...p.c, ratio: { ...p.c.ratio, p: adj[i] } } : { ...p.c, welch: { ...p.c.welch, p: adj[i] } };
			});
		}
		const words = m.mode === 'growth' ? MEASURES[key].words : m.cols[ci].label.toLowerCase();
		const lines = [];
		for (const p of pairs) {
			const s = explainGroups(p.c, groups[p.a].name, groups[p.b].name, words, m.mode === 'growth' ? key : null);
			lines.push(s.join(' '));
		}
		return { lines, holmN: tested.length > 1 ? tested.length : 0 };
	}

	function readingFor(m, groups) {
		if (groups.length) return null; // the group section carries the comparison
		const rows = m.rows.filter((r) => r.g);
		if (!rows.length) return [];
		if (m.mode === 'summary') {
			const unit = S.metricLabel(m.metric).unit;
			const s = rows.map((r) => ({ r, s: r.g })).filter((x) => ok(x.s.mean));
			if (!s.length) return ['Too few readings in this window for a summary.'];
			if (s.length === 1) {
				const x = s[0];
				return [`${x.r.name}: mean ${F.sig(x.s.mean, 3)} ${unit} (SD ${F.sig(x.s.sd, 2)}).`];
			}
			const hiRow = s.reduce((p, q) => (q.s.mean > p.s.mean ? q : p));
			const loRow = s.reduce((p, q) => (q.s.mean < p.s.mean ? q : p));
			return [`Highest mean: ${hiRow.r.name}, ${F.sig(hiRow.s.mean, 3)} ${unit}; lowest: ${loRow.r.name}, ${F.sig(loRow.s.mean, 3)} ${unit}.`];
		}
		if (rows.length === 1) return explainGrowth(rows[0].g, rows[0].name).slice(0, 2);
		if (m.rows.length === 2 && rows.length === 2 && rows.every((r) => r.g.verdict === 'growth')) {
			const [a, b] = rows;
			return explainCompareTwo(compareTwo(a.g, b.g), a.name, b.name, a.g, b.g).slice(0, 2);
		}
		const grew = rows.filter((r) => r.g.verdict === 'growth');
		const out = [];
		if (grew.length) {
			const best = grew.reduce((p, q) => (q.g.mu.value > p.g.mu.value ? q : p));
			const d = best.g.doubling && ok(best.g.doubling.value) ? `, doubling every ${F.hours(best.g.doubling.value)}` : '';
			out.push(grew.length === 1
				? `Only ${best.name} grew: ${F.sig(best.g.mu.value, 2)} per hour at its fastest${d}.`
				: `${best.name} grew fastest: ${F.sig(best.g.mu.value, 2)} per hour${d}.`);
		}
		const none = rows.filter((r) => r.g.verdict !== 'growth');
		if (none.length) {
			const names = none.map((r) => r.name);
			const list = names.length > 2 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join(' and ');
			out.push(`No measurable growth in ${list}.`);
		}
		return out.slice(0, 2);
	}

	// Growth numbers need about an hour of readings: below that, say so and offer one hour around the middle.
	function shortWindow() {
		let span = Infinity;
		let mid = null;
		const fixed = Array.isArray(block.window);
		if (fixed) {
			span = block.window[1] - block.window[0];
			mid = ((block.window[0] + block.window[1]) / 2) * 3600;
		} else if (block.window === 'view' && ctx.isZoomed()) {
			const v = ctx.view();
			span = (v[1] - v[0]) / 3600;
			mid = (v[0] + v[1]) / 2;
		}
		if (!(span < MIN_SPAN_H)) return null;
		const use = () => {
			const full = ctx.fullRange();
			let a = Math.max(full[0], mid - 1800);
			const b = Math.min(full[1], a + 3600);
			a = Math.max(full[0], b - 3600);
			if (fixed) ctx.patchBlock(block.id, { window: [a / 3600, b / 3600] });
			else ctx.setRange([a, b]);
		};
		return h('div', { class: 'st-short' },
			h('p', null, 'Zoom out a little for numbers'),
			h('button', { type: 'button', class: 'btn btn-sm', onclick: use }, 'Use 1 h around here'));
	}

	function setupNotes(m) {
		const notes = [];
		for (const row of m.rows) {
			const w = row.res && row.res.win;
			if (!w || w.skipS === null || !w.whole) continue;
			notes.push({ row, h: w.skipS / 3600 });
		}
		if (!notes.length) return null;
		const wrap = h('div', { class: 'st-notes' });
		const same = notes.length > 1 && notes.length === m.rows.length && notes.every((n) => F.hours(n.h) === F.hours(notes[0].h));
		const listed = notes.slice(0, 3).map((n) => `${n.row.name}: first ${F.hours(n.h)}`).join('; ');
		const what = same ? `First ${F.hours(notes[0].h)} of each run` : notes.length > 3 ? `${listed} and ${notes.length - 3} more` : listed;
		const text = block.setup ? `Set-up time included. ${what}.` : `${what} left out (set-up).`;
		wrap.append(h('span', null, text),
			h('button', { type: 'button', class: 'link', onclick: () => ctx.patchBlock(block.id, { setup: !block.setup }) }, block.setup ? 'Leave it out' : 'Include it'));
		return wrap;
	}

	function render(pendingJobs = null) {
		hideTip();
		const focusKey = keyOfFocus();
		clear(body);
		const m = model();
		if (!m.runs.length) {
			body.append(h('p', { class: 'st-empty' }, 'Add an experiment to see its numbers.'));
			lastCols = [];
			lastRows = [];
			return;
		}
		const short = m.mode === 'growth' ? shortWindow() : null;
		if (short) {
			body.append(short);
			lastCols = [];
			lastRows = [];
			return;
		}
		const groups = groupsOf(m.rows);
		m.allSim = m.rows.length > 1 && m.rows.every((r) => r.run.simulated);
		m.groupCells = groups.map((g) => m.cols.map((c, i) => groupCell(g.members, i)));
		m.cols.forEach((c, i) => evenDecimals([...m.rows.map((r) => r.cells[i]), ...m.groupCells.map((g) => g[i])]));
		const { table } = runTable(m, pendingJobs ? [] : groups);
		lastCols = m.cols;
		lastRows = m.rows;
		if (m.allSim) body.append(h('p', { class: 'st-simline' }, h('span', { class: 'tag tag-quiet' }, 'Simulated'), h('span', { class: 'sr-only' }, ': every run here is simulated data')));

		// The comparison reads first, then the table it comes from.
		if (groups.length && !pendingJobs) {
			const sec = h('div', { class: 'st-group-sec' });
			const keys = m.cols.filter((c, i) => m.groupCells.every((gc) => gc[i].kind === 'num')).map((c) => c.key);
			if (keys.length) {
				if (!keys.includes(compareKey)) compareKey = keys.includes('mu') ? 'mu' : keys[0];
				const sel = h('select', { class: 'sel sel-sm', 'aria-label': 'Compare groups on' },
					keys.map((k) => h('option', { value: k, selected: k === compareKey }, m.cols.find((c) => c.key === k).label)));
				sel.addEventListener('change', () => { compareKey = sel.value; render(); });
				const { lines, holmN } = groupSentences(m, groups, compareKey);
				sec.append(h('div', { class: 'st-compare' }, h('span', { class: 'st-compare-l' }, 'Compare'), sel),
					h('div', { class: 'st-reading' }, lines.map((s) => h('p', null, s)),
						holmN ? h('p', { class: 'st-quiet' }, `p adjusted for ${holmN} comparisons (Holm).`) : null));
			}
			body.append(sec);
		} else {
			const lines = pendingJobs ? [] : readingFor(m, groups) || [];
			if (lines.length) body.append(h('div', { class: 'st-reading' }, lines.map((s) => h('p', null, s))));
		}
		body.append(h('div', { class: 'st-scroll' }, table));
		const notes = setupNotes(m);
		if (notes) body.append(notes);
		const note = methodNote();
		const lines = m.mode === 'growth' ? note : [note[0], note[2], 'Slope is a straight line fitted through the bins over the window.', ...(groups.length ? note.slice(4) : [])];
		body.append(h('details', { class: 'st-how' }, h('summary', null, 'How this is worked out'), h('ul', null, lines.map((s) => h('li', null, s)))));
		restoreFocus(focusKey);
	}

	function keyOfFocus() {
		const a = document.activeElement;
		if (!a || !body.contains(a)) return null;
		const tr = a.closest('tr');
		return { run: tr && tr.dataset.run, cls: a.className, idx: tr ? [...tr.querySelectorAll('[tabindex="0"], button')].indexOf(a) : -1 };
	}

	function restoreFocus(k) {
		if (!k || !k.run) return;
		const tr = body.querySelector(`tr[data-run="${CSS.escape(k.run)}"]`);
		if (!tr) return;
		const list = [...tr.querySelectorAll('[tabindex="0"], button')];
		(list[k.idx] || list[0] || tr).focus({ preventScroll: true });
	}

	// ----- export -----
	function tableRows() {
		const head = ['Run', 'Group'];
		for (const c of lastCols) head.push(`${c.label}${c.unit ? ` (${c.unit})` : ''}`, `${c.label} low`, `${c.label} high`);
		head.push('Note', 'Window');
		const out = [head];
		const fixed = (v) => (ok(v) ? String(+v.toPrecision(6)) : '');
		for (const r of lastRows) {
			const line = [r.name, r.ref.group || ''];
			const notes = [];
			for (const c of r.cells) {
				line.push(c.kind === 'num' ? fixed(c.v) : '', c.kind === 'num' ? fixed(c.lo) : '', c.kind === 'num' ? fixed(c.hi) : '');
				if (c.kind === 'verdict') notes.push(c.text);
				if (c.sub) notes.push(c.sub);
			}
			line.push(notes.join('; '), windowWords());
			out.push(line);
		}
		return out;
	}

	function fileBase() {
		const t = block.title || `numbers-${metricNow()}`;
		return (t.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'numbers').slice(0, 60);
	}

	async function copyTable() {
		const tsv = tableRows().map(tsvRow).join('\n');
		try {
			await navigator.clipboard.writeText(tsv);
			ctx.toast('Table copied');
		} catch {
			ctx.toast('Copy is not allowed here; use Download CSV');
		}
	}

	function downloadCsv() {
		const csv = tableRows().map((r) => csvRow(r)).join('\n') + '\n';
		download(new Blob([csv], { type: 'text/csv' }), `${fileBase()}.csv`);
	}

	function menuItems() {
		return [
			{ label: 'Copy table', icon: 'copy', disabled: !lastRows.length, onSelect: copyTable },
			{ label: 'Download CSV', icon: 'download', disabled: !lastRows.length, onSelect: downloadCsv },
		];
	}

	// ----- subscriptions -----
	ctx.on('runs', () => { renderHeader(); soon(); });
	ctx.on('report', ({ report, prev }) => {
		const b = report.blocks.find((x) => x.id === block.id);
		if (!b) return;
		const xOnly = b === block && prev && prev.x !== report.x;
		block = b;
		renderHeader();
		soon(xOnly ? 150 : 0);
	});
	ctx.on('range', ({ live }) => {
		if (live) return;
		if (block.window === 'view') soon(150);
	});
	ctx.on('theme', () => render());
	renderHeader();
	recompute();

	return {
		el,
		update(b) {
			block = b;
			renderHeader();
			soon();
		},
		destroy() {
			gen++;
			clearTimeout(timer);
			document.removeEventListener('keydown', onEscTip);
			if (fitRun) ctx.emit('fit:show', { runId: fitRun, fit: null, blockId: block.id });
		},
		menuItems,
		focus: () => { const f = el.querySelector('.st-run'); if (f) f.focus(); },
	};
}

// ---------- measure card ----------

const med = (arr) => { const s = arr.slice().sort((p, q) => p - q); return s[s.length >> 1]; };

/** Robust ends (median of the first and last 5 %) of the finite readings in [a, b), and the noise level (SD). */
export function spanEnds(t, v, a, b) {
	const [i0, i1] = S.range(t, a, b);
	const ys = [];
	for (let i = i0; i < i1; i++) if (ok(v[i])) ys.push(v[i]);
	if (ys.length < 3) return null;
	const edge = Math.max(2, Math.floor(ys.length * 0.05));
	const start = med(ys.slice(0, edge));
	const end = med(ys.slice(-edge));
	// Reading-to-reading noise: robust SD of successive differences over sqrt 2.
	const d = [];
	for (let i = 1; i < ys.length; i++) d.push(ys[i] - ys[i - 1]);
	const noise = (1.4826 * mad(d)) / Math.SQRT2;
	return { start, end, delta: end - start, pct: start !== 0 ? (end / start - 1) * 100 : null, noise: ok(noise) ? noise : 0 };
}

/**
 * A clear exponential rise: at least 1.3-fold, beyond the noise, and the least-squares interval of the ln slope above
 * zero (plain, without the autocorrelation allowance, which over a curved span is so wide it would never pass).
 * Returns hours or null.
 */
export function spanDoubling(e, lnSlope) {
	if (!e || !(e.start > 0) || !(e.end / e.start >= 1.3) || !(Math.abs(e.delta) >= 2 * e.noise)) return null;
	if (!lnSlope || !ok(lnSlope.value) || !(lnSlope.value > 0)) return null;
	if (!((ok(lnSlope.loOls) ? lnSlope.loOls : lnSlope.lo) > 0)) return null;
	return Math.LN2 / lnSlope.value;
}

/** Measure card body: change (or "no clear change" within the noise), OD change per hour with its interval, and the
 * doubling time of this span only where the span shows a clear exponential rise. One row per run. */
function renderMeasure(el, { aS, bS, lines, ctx }) {
	const od = lines.some((l) => isOd(l.key));
	const perRun = new Map();
	for (const l of lines) perRun.set(l.runId, (perRun.get(l.runId) || 0) + 1);
	const table = h('table', { class: 'mtable st-mtable' },
		h('thead', null, h('tr', null,
			h('th', { scope: 'col' }, h('span', { class: 'sr-only' }, 'Run')),
			h('th', { scope: 'col' }, 'Change'),
			h('th', { scope: 'col' }, od ? 'OD change per hour' : 'Change per hour'),
			h('th', { scope: 'col', class: 'st-mdbl' }, 'Doubling time (this span)'))));
	const tb = h('tbody');
	const jobs = [];
	for (const l of lines) {
		const run = ctx.run(l.runId);
		const raw = S.seriesOf(run, l.key) || { t: l.t, v: l.v };
		const a = aS - l.offsetS;
		const b = bS - l.offsetS;
		const e = spanEnds(raw.t, raw.v, a, b);
		const sign = (x) => (x > 0 ? '+' : '');
		let change;
		if (!e) change = h('td', null, DASH);
		else if (Math.abs(e.delta) < 2 * e.noise) {
			change = h('td', { class: 'st-mnoise' }, 'No clear change', h('span', { class: 'st-mq' }, ` (within noise ±${F.sig(2 * e.noise, 1)})`));
		} else {
			change = h('td', null, `${sign(e.delta)}${ctx.fmt.num(e.delta, 2)}`, ok(e.pct) ? h('span', { class: 'st-mq' }, ` ${sign(e.pct)}${F.pct(e.pct)}`) : null);
		}
		const slope = h('td', { class: 'st-wait' }, '…');
		const dbl = h('td', { class: 'st-wait st-mdbl' }, '…');
		let name = ctx.shortName ? ctx.shortName(l.runId) : l.name;
		if (perRun.get(l.runId) > 1) name += ` · ${S.metricLabel(l.key).label.replace('OD ', '')}`;
		tb.append(h('tr', null,
			h('th', { scope: 'row', title: l.name }, h('span', { class: 'dot', style: { background: l.colour } }), h('span', { class: 'st-mname' }, name)),
			change, slope, dbl));
		jobs.push({ raw, a, b, e, slope, dbl, od: isOd(l.key) });
	}
	table.append(tb);
	el.append(table);
	const step = () => {
		const j = jobs.shift();
		if (!j) return;
		if (!j.slope.isConnected) return;
		let s = null;
		try { s = summary(j.raw.t, j.raw.v, j.a, j.b); } catch { s = null; }
		clear(j.slope).classList.remove('st-wait');
		if (s && s.slope && ok(s.slope.value)) {
			const r = F.range(s.slope.value, s.slope.lo, s.slope.hi);
			j.slope.append(`${s.slope.value > 0 ? '+' : ''}${F.sig(s.slope.value, 3)}`, h('span', { class: 'st-mq st-mrange' }, `${r.lo} to ${r.hi}`));
		} else {
			const e = j.e;
			j.slope.append(e && j.b > j.a ? `${e.delta > 0 ? '+' : ''}${ctx.fmt.num(e.delta / ((j.b - j.a) / 3600), 2)}` : DASH);
		}
		clear(j.dbl).classList.remove('st-wait');
		const d = j.od && s ? spanDoubling(j.e, s.lnSlope) : null;
		if (ok(d)) {
			j.dbl.append(`${F.sig(d, 3)} h`);
			table.classList.add('has-dbl');
		} else {
			j.dbl.append(DASH);
			j.dbl.title = !j.od ? 'Doubling time is for OD only' : 'No clear exponential rise in this span';
		}
		if (jobs.length) idle(step);
	};
	idle(step);
}
