// One plot (uPlot) with the Lab's interactions: shared cursor, single tooltip, marquee/wheel/pinch/keyboard zoom,
// measure span and card, reset pill, period bands, growth-fit overlay, end labels and lanes under the plot.
//
// DATA LAYOUT. Runs have different time bases. Each line is decimated in its own time (series.decimate, cached), shifted
// to aligned x, and the x values of every line are merged into one ascending array. A line holds `undefined` where it
// has no sample (uPlot joins over undefined) and `null` where the data has a real gap (uPlot breaks the line). Hover
// values are never read from this merged grid: the tooltip looks up each run's own full-resolution transformed series
// at the cursor time, so the numbers are exact. uPlot's own cursor, select and legend are off; this file owns input.

import * as S from '../core/series.js';
import { patchBlock } from '../core/report.js';
import { zoomAt, panBy, pinchRange, marqueeMode, clampRange } from './zoom-math.js';
import { statsWindow } from '../core/stats-window.js';
import { tickStep, tickValues, tickLabels, tickUnit } from '../core/time-axis.js';
import { h, clear, isPhone, reducedMotion, popover, closePopover, icon } from './widgets.js';
import { lanesFor, onLanesChanged } from './lanes.js';
import { entryKey, shownFor, onChange as onLogLines, forget as forgetLogLines } from './log-lines.js';

const MIN_SPAN_S = 60;
const DASHES = [[], [7, 4], [1.5, 3.5], [10, 3, 2, 3]];
let mctx = null;
/** A scratch 2D context for measuring text (never uPlot's own, whose font it would change). */
function measureCtx() {
	if (!mctx) mctx = document.createElement('canvas').getContext('2d');
	return mctx;
}
let uidSeq = 0;

/** Mix two rgb()/rgba() colours: t = 0 gives a, 1 gives b; a's alpha is kept. */
export function mixColour(a, b, t) {
	const pa = /rgba?\(([^)]+)\)/.exec(a);
	const pb = /rgba?\(([^)]+)\)/.exec(b);
	if (!pa || !pb) return a;
	const ca = pa[1].split(/[\s,/]+/).filter(Boolean).map(Number);
	const cb = pb[1].split(/[\s,/]+/).filter(Boolean).map(Number);
	const m = [0, 1, 2].map((i) => Math.round(ca[i] + (cb[i] - ca[i]) * t));
	return `rgba(${m.join(',')},${ca.length > 3 ? ca[3] : 1})`;
}

// ---------- transforms and decimation (cached) ----------

const trCache = new WeakMap();

/** Normalised (and smoothed) values of a series: { t, v (normalised raw), sm (smoothed or null), base, id }. */
export function transformed(series, norm, smoothS) {
	let m = trCache.get(series);
	if (!m) trCache.set(series, (m = new Map()));
	const key = `${norm}|${smoothS}`;
	let out = m.get(key);
	if (!out) {
		const n = S.normalise(series.t, series.v, norm);
		const sm = smoothS > 0 ? S.smooth(series.t, n.v, smoothS) : null;
		out = { t: series.t, v: n.v, sm, base: n.base, id: ++uidSeq, gapS: S.gapThreshold(series.t) };
		m.set(key, out);
	}
	return out;
}

const decCache = new Map();

// A reading gap breaks the line when it is longer than 3x the median step AND wide enough to see (GAP_PX screen
// pixels); the tooltip uses the same rule, so "No readings here" always matches a visible break.
const GAP_PX = 8;

/** Cached series.decimate on (transformed array id, which, range, px), with a break (NaN) in every visible reading gap.
 * Callers pass px = 2 per screen pixel over a range twice the view, so (b - a) / px is one screen pixel. */
function decimated(tr, which, a, b, px) {
	const key = `${tr.id}|${which}|${a}|${b}|${px}`;
	let d = decCache.get(key);
	if (d) {
		decCache.delete(key);
		decCache.set(key, d);
		return d;
	}
	d = S.decimate(tr.t, which === 'sm' ? tr.sm : tr.v, a, b, px);
	d = S.breakGaps(d.t, d.v, Math.max(tr.gapS, (GAP_PX * (b - a)) / Math.max(1, px)));
	decCache.set(key, d);
	if (decCache.size > 160) decCache.delete(decCache.keys().next().value);
	return d;
}

/** The metric a chart block shows: its own when any run has it, else od90 or the first OD key, else anything. */
export function resolveMetric(ctx, block) {
	const runs = ctx.visibleRuns();
	// Every OD angle, unless no run has angles (an imported run with plain 'od'): then the usual choice below.
	if (block.metric === 'od*' && (!runs.length || odKeys(runs).length)) return 'od*';
	if (!runs.length || runs.some((r) => S.seriesOf(r.run, block.metric))) return block.metric;
	for (const k of ['od90']) if (runs.some((r) => S.seriesOf(r.run, k))) return k;
	for (const r of runs) {
		const keys = S.seriesKeys(r.run);
		const od = keys.find((k) => k.startsWith('od'));
		if (od) return od;
	}
	return S.seriesKeys(runs[0].run)[0] || block.metric;
}

/**
 * Everything that was on at some times and off at others during a run, so it can shade the chart's background: each
 * logged period kind (electrolysis settings, OD pauses, people in the lab...), each electrolysis pulse, and sparging.
 * Returns [{ key, label, dflt, windows: Map(runId -> [[t0, t1], ...]) }], only signals both on and off in some run.
 */
export function shadeSignals(runs) {
	const by = new Map();
	const add = (key, label, runId, w, dflt = false) => {
		if (!by.has(key)) by.set(key, { key, label, dflt, windows: new Map() });
		const sig = by.get(key);
		if (!sig.windows.has(runId)) sig.windows.set(runId, []);
		sig.windows.get(runId).push(w);
	};
	for (const r of runs) {
		const run = r.run;
		const id = r.ref.id;
		for (const p of run.periods || []) {
			if (!p || !p.kind || !(p.t1 > p.t0)) continue;
			add(p.kind, p.label || p.kind, id, [p.t0, p.t1], /^el-\d/.test(p.kind));
		}
		for (const w of run.electrolysis || []) if (w[1] > w[0]) add('pulse', 'Electrolysis on (each pulse)', id, [w[0], w[1]]);
		for (const w of run.sparge || []) if (w[1] > w[0]) add('sparge', 'Sparging', id, [w[0], w[1]]);
	}
	// Keep a signal only when, in some run, it was on for part of the run and off for the rest.
	const spanOf = (r) => {
		const keys = Object.keys(r.run.series || {});
		let a = Infinity;
		let b = -Infinity;
		for (const k of keys) { const t = r.run.series[k].t; if (t && t.length) { a = Math.min(a, t[0]); b = Math.max(b, t[t.length - 1]); } }
		return Number.isFinite(a) ? [a, b] : [0, r.run.endS || 0];
	};
	const out = [];
	for (const sig of by.values()) {
		const ok = runs.some((r) => {
			const ws = sig.windows.get(r.ref.id);
			if (!ws) return false;
			const [a, b] = spanOf(r);
			const on = ws.reduce((n, w) => n + Math.max(0, Math.min(b, w[1]) - Math.max(a, w[0])), 0);
			return on > 0 && on < (b - a) * 0.999;
		});
		if (ok) out.push(sig);
	}
	const num = (k) => (/^el-(\d+(\.\d+)?)$/.exec(k) || [])[1];
	return out.sort((p, q) => (num(p.key) && num(q.key) ? parseFloat(num(p.key)) - parseFloat(num(q.key)) : (p.dflt === q.dflt ? p.label.localeCompare(q.label) : p.dflt ? -1 : 1)));
}

/** The signal keys a chart shades: its own choice, else the defaults (electrolysis settings, less any turned off). */
export function shadeActive(block, signals) {
	if (Array.isArray(block.shadeOn)) return new Set(block.shadeOn.filter((k) => signals.some((s) => s.key === k)));
	const hide = new Set((block.shadeHide || []).map((v) => `el-${v}`));
	return new Set(signals.filter((s) => s.dflt && !hide.has(s.key)).map((s) => s.key));
}

/** A signal's tint slot 0..5: the block's choice, else its place among the signals. */
export function shadeSlot(block, signals, key) {
	const legacy = /^el-(.+)$/.exec(key);
	const c = block.shadeColours && (block.shadeColours[key] ?? (legacy ? block.shadeColours[legacy[1]] : undefined));
	if (Number.isInteger(c)) return c;
	const i = signals.findIndex((s) => s.key === key);
	return (i < 0 ? 0 : i) % 6;
}

/** OD keys across runs, ascending angle. */
export function odKeys(runs) {
	const set = new Set();
	for (const r of runs) for (const k of Object.keys(r.run.series)) if (/^od\d/.test(k)) set.add(k);
	return [...set].sort((p, q) => parseFloat(p.slice(2)) - parseFloat(q.slice(2)));
}

/** The lines a chart draws: one per run (per angle for 'od*'). */
export function buildLines(ctx, block, runIds = null, onlyMetric = null) {
	const plan = planLines(ctx, block, runIds, onlyMetric);
	for (const l of plan.lines) l.tr = transformed(l.series, block.norm, block.smoothS);
	return plan;
}

/** Every line a chart draws (experiment × measure, grouped by experiment), named, without the transformed values. */
export function planLines(ctx, block, runIds = null, onlyMetric = null) {
	const metric = resolveMetric(ctx, block);
	const runs = ctx.visibleRuns().filter((r) => !runIds || runIds.includes(r.ref.id));
	let measures = chartMeasures(ctx, block, runs);
	if (onlyMetric) measures = measures.filter((m) => m.metric === onlyMetric).map((m) => ({ ...m, axis: 'l' }));
	const lines = [];
	// Grouped by experiment (in the report's order), then by measure: a second experiment never lands in between.
	for (const r of runs) {
		const own = block.multi && block.runM ? block.runM[r.ref.id] : null;
		let first = true;
		measures.forEach((m, mi) => {
			if (own && !own.includes(m.metric) && !(m.virtual && own.includes('od*'))) return;
			const s = S.seriesOf(r.run, m.metric);
			if (!s) return;
			lines.push({
				runId: r.ref.id, key: m.metric, mIdx: mi, measure: m, axis: m.axis, y2: m.axis === 'r', angleIdx: m.dash, primary: first,
				runName: ctx.nameOf(r.ref.id), name: ctx.nameOf(r.ref.id), short: ctx.shortName ? ctx.shortName(r.ref.id) : ctx.nameOf(r.ref.id),
				offsetS: r.offsetS, dimmed: r.dimmed, series: s,
			});
			first = false;
		});
	}
	// Names: one experiment -> the measure; one measure -> the experiment; several of both -> "<experiment> <measure>".
	const nRuns = new Set(lines.map((l) => l.runId)).size;
	const nKeys = new Set(lines.map((l) => l.key)).size;
	for (const l of lines) {
		const mName = S.metricLabel(l.key).label;
		if (nRuns <= 1 && nKeys > 1) l.name = l.short = mName;
		else if (nKeys > 1) { l.name = `${l.runName} ${mName}`; l.short = `${l.short} ${mName}`; }
	}
	return { metric: onlyMetric || metric, lines, keys: [...new Set(lines.map((l) => l.key))], measures, nRuns, nKeys };
}

/**
 * The measures a chart shows, in order, each { metric, axis 'l'|'r', colour -1..8, dash 0..3, width|null }: the first
 * one, then the extra ones (multiple measures). 'OD, all angles' stands for every OD angle on the left.
 */
export function chartMeasures(ctx, block, runs = ctx.visibleRuns()) {
	const metric = resolveMetric(ctx, block);
	if (metric === 'od*') return odKeys(runs).map((k, i) => ({ metric: k, axis: 'l', colour: -1, dash: i % 4, width: null, virtual: true }));
	const st = block.style0 || { colour: -1, dash: 0, width: null };
	const out = [{ metric, axis: 'l', colour: st.colour, dash: st.dash, width: st.width }];
	if (block.multi) for (const e of block.extra || []) if (e.metric !== metric) out.push({ ...e });
	return out;
}

/**
 * A line's colour: its measure's chosen colour, else its experiment's; with one experiment showing several measures in
 * its own colour, each further measure is a darker or lighter step of it. The legend and the chart use this one rule.
 */
export function seriesColour(ctx, line, lines, alpha = 1) {
	const st = line.measure || {};
	if (st.colour >= 0) return ctx.token(st.colour === 8 ? 'ink' : `s${st.colour + 1}`, alpha);
	const base = ctx.colourOf(line.runId, alpha);
	const same = lines.filter((l) => l.runId === line.runId && !(l.measure && l.measure.colour >= 0));
	const one = new Set(lines.map((l) => l.runId)).size === 1;
	const i = same.findIndex((l) => l.key === line.key && l.runId === line.runId);
	if (!one || i <= 0) return base;
	return [base, mixColour(base, ctx.token('ink'), 0.4), mixColour(base, ctx.token('bg'), 0.45), mixColour(base, ctx.token('ink'), 0.65)][i % 4];
}

/** A line's drawn width: its measure's choice, else the chart's default. */
export function seriesWidth(line, dflt) {
	return (line.measure && line.measure.width) || dflt;
}

/** True for OD measures (one angle or all angles). */
export function isOdMetric(metric) {
	return metric === 'od*' || /^od\d*$/.test(metric || '');
}

/** The y-axis label naming every change to the values. */
export function yLabel(block, metric) {
	const m = metric === 'od*' ? { label: 'OD, all angles', unit: 'OD (a.u.)' } : S.metricLabel(metric);
	const parts = [];
	if (block.norm === 'raw') parts.push(m.unit === 'OD (a.u.)' ? 'a.u.' : m.unit);
	else parts.push({ fold: '× start', delta: 'change from start', unit: '0 to 1' }[block.norm]);
	if (block.scale === 'log') parts.push('log scale');
	if (block.smoothS > 0) parts.push(`${smoothLabel(block.smoothS)} smoothing`);
	return `${m.label} (${parts.filter(Boolean).join(', ')})`;
}

/** '5 min' for 300. */
export function smoothLabel(s) {
	return s >= 3600 ? `${s / 3600} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`;
}

/** Index of the sample nearest t in ascending times, or -1. */
function nearestIdx(t, x) {
	let lo = 0;
	let hi = t.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (t[mid] < x) lo = mid + 1;
		else hi = mid;
	}
	if (lo >= t.length) return t.length - 1;
	if (lo > 0 && x - t[lo - 1] < t[lo] - x) return lo - 1;
	return lo;
}

/** Value of a line at aligned x (nearest finite sample within tolS), or NaN. Inside a reading gap (where the line is
 * broken) and beyond either end only `edgeS` (about a pixel column) is allowed, so the tooltip agrees with the line. */
export function valueAt(line, xS, tolS, edgeS = tolS, minGapS = 0) {
	const tr = line.tr;
	const arr = tr.sm || tr.v;
	const x = xS - line.offsetS;
	let i = nearestIdx(tr.t, x);
	if (i < 0) return NaN;
	const gapS = Math.max(minGapS, tr.gapS === undefined ? S.gapThreshold(tr.t) : tr.gapS);
	const n = tr.t.length;
	if (x < tr.t[0] || x > tr.t[n - 1]) tolS = Math.min(tolS, edgeS);
	else {
		const j = tr.t[i] <= x ? i : i - 1; // the sample at or before x
		if (j >= 0 && j + 1 < n && tr.t[j + 1] - tr.t[j] > gapS) tolS = Math.min(tolS, edgeS);
	}
	for (let k = 0; k < 6 && i >= 0 && i < arr.length; k++) {
		if (Number.isFinite(arr[i]) && Math.abs(tr.t[i] - x) <= tolS) return arr[i];
		i += k % 2 ? k + 1 : -(k + 1);
	}
	return NaN;
}

/** Extent of values ignoring brief spikes: the 0.5 and 99.5 percentiles, widened to the full range when that is
 * within a quarter more (so honest maxima stay in view and only isolated spikes are clipped). */
export function robustExtent(vals) {
	const n = vals.length;
	if (!n) return null;
	const s = Float64Array.from(vals).sort();
	const lo = s[0];
	const hi = s[n - 1];
	if (n < 50) return [lo, hi];
	const qa = s[Math.floor(n * 0.005)];
	const qb = s[Math.min(n - 1, Math.ceil(n * 0.995))];
	const span = qb - qa || Math.abs(qb) || 1;
	return [lo >= qa - span * 0.25 ? lo : qa, hi <= qb + span * 0.25 ? hi : qb];
}

// ---------- axis ticks ----------

// ---------- the chart ----------

/**
 * Make a chart inside `el`. opts: { ctx, block, runIds (null = all visible), height, onToggleTable(), onYExtent(chart, [lo, hi]),
 * onXUnit(unit) (the x labels switched between hours, hours:minutes and hours:minutes:seconds) }.
 * Returns { el, update(block), destroy(), toPng() -> Promise<Blob>, showFit(runId, fit | null), setSharedY(range | null),
 * yExtent(), focus(), id }.
 */
export function createChart(el, opts) {
	const { ctx } = opts;
	let block = opts.block;
	const id = `chart:${++uidSeq}`;
	// An application region: arrow keys, +, -, M and T belong to the chart while it has focus.
	const root = h('div', { class: 'chart', role: 'application', tabindex: '0', 'aria-roledescription': 'chart' });
	const yCap = h('div', { class: 'chart-ycap', 'aria-hidden': 'true' });
	const plotHost = h('div', { class: 'chart-plot' });
	const lanesHost = h('div', { class: 'chart-lanes' });
	const msg = h('div', { class: 'chart-msg', hidden: true });
	const tip = h('div', { class: 'chart-tip', hidden: true, 'aria-hidden': 'true' });
	const endLabels = h('div', { class: 'chart-ends', 'aria-hidden': 'true' });
	const desc = h('p', { class: 'sr-only', id: `${id.replace(':', '-')}-d` });
	const keyHint = h('p', { class: 'sr-only', id: `${id.replace(':', '-')}-k` }, 'Arrow keys move the cursor. T shows the data as a table.');
	root.setAttribute('aria-describedby', `${keyHint.id} ${desc.id}`);
	// Click an axis for its settings (y: auto, min, max, linear or log; time: auto, min, max, first or last minutes).
	const yHit = h('button', { type: 'button', class: 'axis-hit axis-hit-y', title: 'Y axis: auto, minimum, maximum, scale, grid lines', 'aria-label': 'Y axis settings', 'aria-haspopup': 'dialog' });
	const xHit = h('button', { type: 'button', class: 'axis-hit axis-hit-x', title: 'Time axis: auto, from, to, first or last minutes, grid lines', 'aria-label': 'Time axis settings', 'aria-haspopup': 'dialog' });
	const y2Hit = h('button', { type: 'button', class: 'axis-hit axis-hit-y2', hidden: true, title: 'Right axis: auto, minimum, maximum, grid lines', 'aria-label': 'Right axis settings', 'aria-haspopup': 'dialog' });
	yHit.addEventListener('click', () => openAxis('y'));
	y2Hit.addEventListener('click', () => openAxis('y2'));
	xHit.addEventListener('click', () => openAxis('x'));
	root.append(yCap, plotHost, lanesHost, msg, tip, endLabels, yHit, y2Hit, xHit, keyHint, desc);
	el.append(root);

	let u = null;
	let structKey = '';
	let built = null; // { metric, lines, keys }
	let curView = ctx.view();
	let curY = [0, 1];
	let dataY = null;
	let sharedY = null;
	let width = 0;
	let destroyed = false;
	let measure = null; // { aS, bS }
	let measureCard = null;
	let keyMeasureStart = null;
	let ptrX = null; // last pointer px in the plot (for the tooltip)
	let ptrY = null;
	let tipOn = false;
	const tempFits = new Map();
	const autoFits = new Map(); // fitKey(line) -> fit | null (null: computed, none found)
	const fitKey = (line) => `${line.runId}|${line.key}|${block.norm}|${block.smoothS}`;
	let laneInst = [];
	let laneKey = '';
	let matchGuide = null;
	let statsMod = null;

	const dpr = () => window.devicePixelRatio || 1;
	const plotW = () => (u ? u.bbox.width / dpr() : 0);
	const plotL = () => (u ? u.bbox.left / dpr() : 0);
	const plotT = () => (u ? u.bbox.top / dpr() : 0);
	const plotH = () => (u ? u.bbox.height / dpr() : 0);
	const xToPx = (x) => ((x - curView[0]) / (curView[1] - curView[0])) * plotW();
	const pxToX = (px) => curView[0] + (px / plotW()) * (curView[1] - curView[0]);
	const height = () => opts.height || (isPhone() ? Math.round(Math.max(240, Math.min(window.innerHeight * 0.55, 420))) : 320);
	const endLabelsOn = () => built && !(built.extras || []).some((e) => e.axis === 'r') && new Set(built.lines.map((l) => l.runId)).size <= 4 && built.lines.length <= 9 && root.clientWidth >= 600 && !opts.runIds;

	// ----- colours -----
	// All angles of one run: three lightness steps of its colour (as is, darker, lighter) as well as the dashes.
	const lineColour = (line, a = 1) => seriesColour(ctx, line, built ? built.lines : [line], a);
	const strokeOf = (line, alpha = 1) => () => {
		let a = alpha;
		const hr = ctx.hoverRun();
		if (hr && hr !== line.runId) a *= 0.35;
		if (line.dimmed) a *= 0.45;
		if (built && built.groupKeys && built.groupKeys.has(`${line.runId}|${line.key}`)) a *= 0.3; // group average: members faint
		return lineColour(line, a);
	};

	// ----- group average (Show > Group average) -----
	// Runs sharing a RunRef.group (per series key) as a median line with a min-to-max band, on a grid of about one bin
	// per pixel column (never finer than six reading steps, median per run); a bin needs values from EVERY member, so
	// the average stops where any run has no data.
	function groupAverages(lines, px) {
		const refs = new Map(ctx.report().runs.map((r) => [r.id, r]));
		const by = new Map();
		for (const l of lines) {
			const g = refs.get(l.runId) && refs.get(l.runId).group;
			if (!g || l.dimmed) continue;
			const k = `${g}|${l.key}`;
			if (!by.has(k)) by.set(k, { name: g, key: l.key, angleIdx: l.angleIdx, members: [] });
			by.get(k).members.push(l);
		}
		const span = curView[1] - curView[0];
		const out = [];
		for (const grp of by.values()) {
			if (grp.members.length < 2) continue;
			let step = span / Math.max(50, px);
			for (const l of grp.members) {
				const t = l.tr.t;
				if (t.length > 1) step = Math.max(step, (6 * (t[t.length - 1] - t[0])) / (t.length - 1));
			}
			const x0 = curView[0] - span * 0.05;
			const n = Math.min(4000, Math.ceil((span * 1.1) / step) + 1);
			const xs = new Float64Array(n);
			const mean = new Float64Array(n).fill(NaN);
			const lo = new Float64Array(n).fill(NaN);
			const hi = new Float64Array(n).fill(NaN);
			const buf = [];
			for (let i = 0; i < n; i++) {
				const x = x0 + i * step;
				xs[i] = x;
				let c = 0;
				let mn = Infinity;
				let mx = -Infinity;
				const vals = [];
				for (const l of grp.members) {
					const arr = l.tr.sm || l.tr.v;
					const [i0, i1] = S.range(l.tr.t, x - step / 2 - l.offsetS, x + step / 2 - l.offsetS);
					buf.length = 0;
					for (let j = i0; j < i1; j++) if (Number.isFinite(arr[j])) buf.push(arr[j]);
					if (!buf.length) continue;
					buf.sort((p, q) => p - q);
					const v = buf[buf.length >> 1]; // per-run bin median: one bubble spike does not move the average
					vals.push(v);
					c++;
					if (v < mn) mn = v;
					if (v > mx) mx = v;
				}
				if (c === grp.members.length) {
					vals.sort((p, q) => p - q);
					const m = vals.length >> 1;
					mean[i] = vals.length % 2 ? vals[m] : (vals[m - 1] + vals[m]) / 2; // median of the members
					lo[i] = mn;
					hi[i] = mx;
				}
			}
			out.push({ name: grp.name, runId: grp.members[0].runId, angleIdx: grp.angleIdx, n: grp.members.length, keys: grp.members.map((l) => `${l.runId}|${l.key}`), xs, mean, lo, hi });
		}
		return out;
	}

	function drawGroups(uu, band) {
		if (!built || !built.groups || !built.groups.length) return;
		const c = uu.ctx;
		const { left, top, width: w, height: ht } = uu.bbox;
		const d = dpr();
		const logY = block.scale === 'log';
		const okv = (v) => Number.isFinite(v) && !(logY && v <= 0);
		c.save();
		c.beginPath();
		c.rect(left, top, w, ht);
		c.clip();
		for (const g of built.groups) {
			const px = (i) => uu.valToPos(g.xs[i], 'x', true);
			if (band) {
				c.fillStyle = ctx.colourOf(g.runId, 0.16);
				let i = 0;
				while (i < g.xs.length) {
					while (i < g.xs.length && !(okv(g.lo[i]) && okv(g.hi[i]))) i++;
					const a = i;
					while (i < g.xs.length && okv(g.lo[i]) && okv(g.hi[i])) i++;
					if (i - a < 2) continue;
					c.beginPath();
					for (let k = a; k < i; k++) c[k === a ? 'moveTo' : 'lineTo'](px(k), uu.valToPos(g.hi[k], 'y', true));
					for (let k = i - 1; k >= a; k--) c.lineTo(px(k), uu.valToPos(g.lo[k], 'y', true));
					c.closePath();
					c.fill();
				}
			} else {
				c.strokeStyle = ctx.token('ink');
				c.lineWidth = 2.5 * d;
				c.lineJoin = 'round';
				c.setLineDash(DASHES[g.angleIdx % 4].map((v) => v * d));
				c.beginPath();
				let on = false;
				for (let k = 0; k < g.xs.length; k++) {
					if (!okv(g.mean[k])) { on = false; continue; }
					const x = px(k);
					const y = uu.valToPos(g.mean[k], 'y', true);
					if (on) c.lineTo(x, y);
					else { c.moveTo(x, y); on = true; }
				}
				c.stroke();
				c.setLineDash([]);
				// A small label at the line's last drawn point (inside the plot, on a paper backing).
				for (let k = g.xs.length - 1; k >= 0; k--) {
					if (!okv(g.mean[k])) continue;
					const x = px(k);
					if (x < left || x > left + w) continue;
					const y = uu.valToPos(g.mean[k], 'y', true);
					c.font = `600 ${11 * d}px Arial, sans-serif`;
					c.textAlign = 'left';
					const tw = c.measureText(g.name).width;
					const lx = Math.min(x + 6 * d, left + w - tw - 4 * d);
					const ly = Math.max(top + 2 * d, Math.min(y - 18 * d, top + ht - 16 * d));
					c.fillStyle = ctx.token('bg', 0.85);
					c.fillRect(lx - 3 * d, ly, tw + 6 * d, 15 * d);
					c.fillStyle = ctx.token('ink');
					c.textBaseline = 'top';
					c.fillText(g.name, lx, ly + 2 * d);
					break;
				}
			}
		}
		c.restore();
	}

	// ----- build or refresh uPlot -----
	function render() {
		if (destroyed) return;
		const fresh = ctx.report().blocks.find((b) => b.id === block.id);
		if (fresh) block = fresh;
		curView = ctx.view();
		built = buildLines(ctx, block, opts.runIds, opts.metric || null);
		const px = Math.max(50, Math.round(plotW() || root.clientWidth - 60));
		const span = curView[1] - curView[0];
		const pad = span * 0.5;
		const logY = block.scale === 'log';
		const decs = [];
		let total = 0;
		for (const line of built.lines) {
			const a = curView[0] - pad - line.offsetS;
			const b = curView[1] + pad - line.offsetS;
			const main = decimated(line.tr, line.tr.sm ? 'sm' : 'v', a, b, px * 2);
			const raw = line.tr.sm ? decimated(line.tr, 'v', a, b, px * 2) : null;
			decs.push({ line, main, raw });
			total += main.t.length;
		}
		// Every OD angle ('od*') is one measure on the left axis: its angles are not extra measures for the caption.
		const extras = built.metric === 'od*' ? [] : built.measures.slice(1);
		built.extras = extras;
		// Merge every x onto one ascending grid.
		const all = new Float64Array(decs.reduce((n, d) => n + d.main.t.length + (d.raw ? d.raw.t.length : 0), 0));
		let k = 0;
		for (const d of decs) {
			for (let i = 0; i < d.main.t.length; i++) all[k++] = d.main.t[i] + d.line.offsetS;
			if (d.raw) for (let i = 0; i < d.raw.t.length; i++) all[k++] = d.raw.t[i] + d.line.offsetS;
		}
		all.sort();
		let n = 0;
		for (let i = 0; i < all.length; i++) if (i === 0 || all[i] !== all[i - 1]) all[n++] = all[i];
		const xs = Array.from(all.subarray(0, n));
		const seen = [];
		const seenX = [];
		const fill = (dec, off, track) => {
			const out = new Array(n);
			let j = 0;
			for (let i = 0; i < dec.t.length; i++) {
				const x = dec.t[i] + off;
				while (xs[j] < x) j++;
				let v = dec.v[i];
				if (!Number.isFinite(v) || (logY && v <= 0)) v = null;
				out[j] = v;
				if (track && v !== null && x >= curView[0] && x <= curView[1]) { seen.push(v); seenX.push(x); }
			}
			return out;
		};
		const data = [xs];
		const series = [{}];
		const lw = total > 20000 ? 1.25 : 1.75;
		const seen2 = [];
		const seenL = [];
		for (const d of decs) {
			if (d.line.y2) {
				const col = fill(d.main, d.line.offsetS, false);
				for (let i = 0; i < col.length; i++) if (col[i] !== null && col[i] !== undefined && xs[i] >= curView[0] && xs[i] <= curView[1]) seen2.push(col[i]);
				data.push(col);
				series.push({ scale: 'y2', stroke: strokeOf(d.line), width: seriesWidth(d.line, lw), dash: DASHES[d.line.angleIdx % 4], points: { show: false } });
				d.dataIdx = data.length - 1;
				continue;
			}
			if (d.raw) {
				data.push(fill(d.raw, d.line.offsetS, false));
				series.push({ stroke: strokeOf(d.line, 0.25), width: 1, dash: DASHES[d.line.angleIdx % 4], points: { show: false } });
			}
			// Left-axis measures other than the first widen the axis without setting the "honest" OD top.
			const isMain = d.line.key === built.measures[0].metric || built.metric === 'od*';
			const col = fill(d.main, d.line.offsetS, isMain);
			if (!isMain) for (let i = 0; i < col.length; i++) if (col[i] !== null && col[i] !== undefined && xs[i] >= curView[0] && xs[i] <= curView[1]) seenL.push(col[i]);
			data.push(col);
			series.push({ stroke: strokeOf(d.line), width: seriesWidth(d.line, lw), dash: DASHES[d.line.angleIdx % 4], points: { show: false } });
			d.dataIdx = data.length - 1;
		}
		built.decs = decs;
		built.groups = block.show.group && !opts.runIds ? groupAverages(built.lines, px) : [];
		built.groupKeys = new Set(built.groups.flatMap((g) => g.keys));
		// Nothing inside the view (zoomed into a reading gap): scale to the readings either side, not to 0 to 1.
		if (!seen.length) for (const line of built.lines.filter((l) => !l.y2)) for (const v of edgeValues(line)) if (!(logY && v <= 0)) seen.push(v);
		zeroMode = isOdMetric(built.metric) && !logY && !block.tight;
		// The honest top is a percentile of the readings themselves (min/max decimation over-represents spikes).
		dataY = zeroMode ? S.honestExtent(seenX.length ? viewValues() : seen) : robustExtent(seen);
		// Extra measures on the left axis widen it to fit them too.
		const eL = robustExtent(seenL);
		if (eL) dataY = dataY ? [Math.min(dataY[0], eL[0]), Math.max(dataY[1], eL[1])] : eL;
		clipped = [];
		if (zeroMode && dataY && !block.y) {
			// Spikes above the top: a caret at the top edge at their x (one per few pixels).
			let last = -Infinity;
			const order = seenX.map((x, i) => i).filter((i) => seen[i] > dataY[1]).sort((p, q) => seenX[p] - seenX[q]);
			const minGap = (curView[1] - curView[0]) / Math.max(1, px) * 14;
			for (const i of order) if (seenX[i] - last > minGap) { clipped.push(seenX[i]); last = seenX[i]; }
		}
		msg.hidden = true;
		curY = yRange();
		const right = extras.filter((e) => e.axis === 'r');
		y2Range = null;
		y2Data = null;
		if (right.length) {
			const e = robustExtent(seen2);
			if (e) {
				const p = (e[1] - e[0]) * 0.08 || Math.abs(e[0]) * 0.1 || 1;
				y2Data = [e[0] - p, e[1] + p];
			}
			y2Range = block.y2 || y2Data;
		}
		const key = JSON.stringify([series.map((s) => [s.width, s.dash, s.scale]), logY, block.metric, extras, block.grid, height(), endLabelsOn(), ctx.report().align, themeKey]);
		msg.hidden = built.lines.length > 0 && seenX.length > 0;
		if (!built.lines.length) {
			clear(msg).append(ctx.runs().size ? `No ${built.metric === 'od*' ? 'OD' : S.metricLabel(built.metric).label} in ${opts.runIds ? 'this run' : 'these runs'}` : 'Loading…');
		} else if (!seenX.length) clear(msg).append('No readings in this span');
		if (!u || key !== structKey) {
			structKey = key;
			if (u) u.destroy();
			u = new uPlot(makeOpts(series, logY), data, plotHost);
			bindOver();
		} else {
			u.setData(data, false);
		}
		u.setScale('x', { min: curView[0], max: curView[1] });
		u.setScale('y', { min: curY[0], max: curY[1] });
		if (right.length && y2Range) u.setScale('y2', { min: y2Range[0], max: y2Range[1] });
		const lab = (e) => { const l = S.metricLabel(e.metric); return l.unit ? `${l.label} (${l.unit})` : l.label; };
		const leftX = extras.filter((e) => e.axis === 'l');
		yCap.textContent = yLabel(block, built.metric) + (leftX.length ? `, ${leftX.map(lab).join(', ')}` : '') + (right.length ? `  ·  right axis: ${right.map(lab).join(', ')}` : '');
		// The caption only earns its line when it says more than the title above it (a unit alone does not).
		const plain = block.norm === 'raw' && block.scale !== 'log' && !(block.smoothS > 0);
		const shown = (opts.titleOf ? opts.titleOf() : '') || '';
		yCap.classList.toggle('chart-ycap-quiet', plain && !!shown && yLabel(block, built.metric).startsWith(shown));
		describe();
		if (opts.onYExtent) opts.onYExtent(api, dataY);
		if (block.show.fit) computeFits();
		afterScale();
	}

	/** Finite readings of every line inside the view (at most about 40k per line, evenly strided). */
	function viewValues() {
		const out = [];
		for (const line of built.lines) {
			if (line.y2 || (built.metric !== 'od*' && line.key !== built.measures[0].metric)) continue;
			const arr = line.tr.sm || line.tr.v;
			const [i0, i1] = S.range(line.tr.t, curView[0] - line.offsetS, curView[1] - line.offsetS);
			const step = Math.max(1, Math.floor((i1 - i0) / 40000));
			for (let i = i0; i < i1; i += step) if (Number.isFinite(arr[i])) out.push(arr[i]);
		}
		return out;
	}

	/** The last finite value before the view and the first after it (a line crossing a view that holds no reading). */
	function edgeValues(line) {
		const arr = line.tr.sm || line.tr.v;
		const t = line.tr.t;
		const [i0, i1] = S.range(t, curView[0] - line.offsetS, curView[1] - line.offsetS);
		const out = [];
		for (let i = i0 - 1; i >= 0 && i > i0 - 200; i--) if (Number.isFinite(arr[i])) { out.push(arr[i]); break; }
		for (let i = i1; i < t.length && i < i1 + 200; i++) if (Number.isFinite(arr[i])) { out.push(arr[i]); break; }
		return out;
	}

	function yRange() {
		const logY = block.scale === 'log';
		let r = block.y || sharedY || dataY;
		if (!r) r = logY ? [0.01, 1] : [0, 1];
		let [a, b] = r;
		if (!block.y && zeroMode) {
			// Honest OD axis: zero at the bottom edge, the top already holds 10 % headroom.
			if (a < 0) a -= (b - a) * 0.04;
		} else if (!block.y) {
			if (logY) {
				a = Math.max(a, 1e-6);
				const f = Math.pow(b / a, 0.05) || 1.1;
				a /= f;
				b *= f;
			} else {
				const p = (b - a) * 0.06 || Math.abs(a) * 0.1 || 0.1;
				a -= p;
				b += p;
			}
		}
		if (logY) {
			a = Math.max(a, 1e-6);
			if (!(b > a)) b = a * 10;
		} else if (!(b > a)) {
			b = a + 1;
		}
		return [a, b];
	}

	let y2Range = null; // the right axis (extra measures on the right)
	let y2Data = null; // the right axis fitted to its readings
	let themeKey = 0;
	let zeroMode = false; // linear OD axis that includes zero (unless the block asks to fit the data)
	let clipped = []; // x of readings above the top of an honest axis
	let xUnit = null; // what the x tick labels show: 'h' | 'hm' | 'hms' | 'clock'

	function makeOpts(series, logY) {
		const ink2 = ctx.token('ink2');
		const rule = ctx.token('rule');
		const font = '12px Arial, sans-serif';
		const align = ctx.report().align;
		return {
			width: Math.max(200, root.clientWidth),
			height: height(),
			pxAlign: 1,
			padding: [10, endLabelsOn() ? 120 : 14, 0, 0],
			cursor: { show: false, drag: { x: false, y: false, setScale: false }, points: { show: false } },
			select: { show: false },
			legend: { show: false },
			scales: {
				x: { time: false, auto: false, range: () => [curView[0], curView[1]] },
				y: logY ? { distr: 3, log: 10, auto: false, range: () => [curY[0], curY[1]] } : { auto: false, range: () => [curY[0], curY[1]] },
				...(series.some((x) => x.scale === 'y2') ? { y2: { auto: false, range: () => (y2Range ? [y2Range[0], y2Range[1]] : [0, 1]) } } : {}),
			},
			axes: [
				{
					stroke: ink2, font, size: align === 'clock' ? 44 : 30, gap: 6,
					grid: gridOf('x'), ticks: { stroke: rule, width: 1, size: 4 },
					splits: (uu, ai, min, max) => tickValues(min, max, gridStep('x') || tickStep(max - min, Math.max(uu.bbox.width / dpr(), root.clientWidth - 80))),
					values: (uu, splits) => {
						const step = splits.length > 1 ? splits[1] - splits[0] : 3600;
						const unit = align === 'clock' ? 'clock' : tickUnit(step);
						if (unit !== xUnit) {
							xUnit = unit;
							if (opts.onXUnit) opts.onXUnit(unit);
						}
						return tickLabels(splits, align);
					},
				},
				{
					stroke: ink2, font, gap: 6, size: (uu, values) => {
						if (!values) return 44;
						const c = measureCtx();
						c.font = font;
						const w = Math.max(...values.map((v) => c.measureText(v).width));
						return Math.ceil(w + 14);
					},
					grid: gridOf('y'), ticks: { show: false },
					...(gridStep('y') && !logY ? { splits: (uu, ai, min, max) => stepSplits(min, max, gridStep('y')) } : {}),
					values: (uu, splits, ai, space, incr) => splits.map((v) => fmtTick(v, incr)),
				},
				...(series.some((x) => x.scale === 'y2') ? [{
					scale: 'y2', side: 1, stroke: ink2, font, gap: 6, size: 52, grid: gridOf('y2', false), ticks: { show: false },
					...(gridStep('y2') ? { splits: (uu, ai, min, max) => stepSplits(min, max, gridStep('y2')) } : {}),
					values: (uu, splits, ai, space, incr) => splits.map((v) => fmtTick(v, incr)),
				}] : []),
			],
			series,
			hooks: {
				drawClear: [drawBands],
				drawAxes: [drawMinorGrid],
				draw: [drawOverlays],
				setScale: [() => afterScale()],
				setSize: [() => afterScale()],
			},
		};
	}

	// ----- grid lines (each axis's edit box: major and minor, spacing, line type, colour) -----
	const GRID_DASH = [[], [4, 4], [1, 3]];
	const gridCfg = (ax, majorDefault = true) => {
		const g = (block.grid || {})[ax];
		return g || { major: majorDefault, minor: false, step: null, minorN: 5, dash: 0, colour: 0 };
	};
	const gridColour = (g, a = 1) => ctx.token(['rule', 'ink2', 'pru'][g.colour] || 'rule', a);
	/** uPlot grid options for an axis's major lines. */
	function gridOf(ax, majorDefault = true) {
		const g = gridCfg(ax, majorDefault);
		return g.major ? { show: true, stroke: gridColour(g, g.colour ? 0.45 : 1), width: 1, dash: GRID_DASH[g.dash] } : { show: false };
	}
	/** An axis's chosen major spacing in its own units (seconds for time; the editor takes hours), or null = automatic. */
	function gridStep(ax) {
		const g = (block.grid || {})[ax];
		if (!g || !g.step) return null;
		return ax === 'x' ? g.step * 3600 : g.step;
	}
	/** Ticks every step from min to max (at most 200). */
	function stepSplits(min, max, step) {
		const out = [];
		if (!(step > 0) || !(max > min) || (max - min) / step > 200) return out;
		for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9; v += step) out.push(+v.toPrecision(12));
		return out;
	}
	/** Minor lines: each major gap split into minorN parts, under the readings. */
	function drawMinorGrid(uu) {
		const c = uu.ctx;
		const { left, top, width: w, height: ht } = uu.bbox;
		c.save();
		uu.axes.forEach((axis, ai) => {
			const ax = ai === 0 ? 'x' : axis.scale === 'y2' ? 'y2' : 'y';
			const g = gridCfg(ax, ax !== 'y2');
			const sp = axis._splits;
			if (!g.minor || !sp || sp.length < 2) return;
			c.strokeStyle = gridColour(g, g.colour ? 0.3 : 0.75);
			c.lineWidth = 1;
			c.setLineDash((GRID_DASH[g.dash] || []).map((x) => x * dpr()));
			c.beginPath();
			const scaleKey = ai === 0 ? 'x' : axis.scale || 'y';
			const step = sp[1] - sp[0];
			for (let i = -1; i < sp.length; i++) {
				for (let k = 1; k < g.minorN; k++) {
					const v = sp[0] + (i + k / g.minorN) * step;
					const p = Math.round(uu.valToPos(v, scaleKey, true)) + 0.5;
					if (ai === 0) { if (p > left && p < left + w) { c.moveTo(p, top); c.lineTo(p, top + ht); } }
					else if (p > top && p < top + ht) { c.moveTo(left, p); c.lineTo(left + w, p); }
				}
			}
			c.stroke();
		});
		c.restore();
	}

	// Tick labels carry exactly the decimals their increment needs (0.0025 steps -> 4 decimals, never rounded).
	const fmtTick = (v, incr) => {
		if (v === null || v === undefined || !Number.isFinite(v)) return '';
		if (v === 0) return '0';
		const a = Math.abs(v);
		let dec = 0;
		if (block.scale === 'log' || !(incr > 0)) {
			dec = a >= 1 ? 0 : Math.min(10, Math.ceil(-Math.log10(a)) + 1);
			return String(+v.toFixed(dec)).replace('-', '−');
		}
		while (dec < 10 && Math.abs(Math.round(incr * 10 ** dec) - incr * 10 ** dec) > 1e-6) dec++;
		const s = a >= 10000 && dec === 0 ? Math.round(v).toLocaleString('en-GB') : v.toFixed(dec);
		return s.replace('-', '−');
	};

	/** True when the page is dark (the background is dark). */
	function isDark() {
		const m = /(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(ctx.token('bg'));
		return !!m && +m[1] + +m[2] + +m[3] < 384;
	}

	// ----- canvas overlays -----
	function periodRun() {
		const runs = ctx.visibleRuns().filter((r) => !opts.runIds || opts.runIds.includes(r.ref.id));
		if (runs.length === 1) return runs[0];
		const hr = ctx.hoverRun();
		return runs.find((r) => r.ref.id === hr) || null;
	}

	function drawBands(uu) {
		drawGroups(uu, true);
		if (!block.show.periods) return;
		const r = periodRun();
		if (!r) return;
		const c = uu.ctx;
		const { left, top, width: w, height: ht } = uu.bbox;
		const d = dpr();
		c.save();
		c.beginPath();
		c.rect(left, top, w, ht);
		c.clip();
		c.font = `${11 * d}px Arial, sans-serif`;
		c.textBaseline = 'top';
		c.textAlign = 'left'; // uPlot leaves 'right' behind from the y axis
		// Shading: every on/off signal the chart's Shading menu switched on, one tint each; long periods carry their name.
		// Dark backgrounds need a stronger tint to show.
		const sigs = shadeSignals(ctx.visibleRuns());
		const active = shadeActive(block, sigs);
		const dark = isDark();
		let labelEnd = -Infinity;
		for (const sig of sigs) {
			if (!active.has(sig.key)) continue;
			const tint = `sh${shadeSlot(block, sigs, sig.key) + 1}`;
			const many = sig.key === 'pulse' || sig.key === 'sparge';
			const ws = (sig.windows.get(r.ref.id) || []).slice().sort((p, q) => p[0] - q[0]);
			for (const [t0, t1] of ws) {
				const x0 = uu.valToPos(t0 + r.offsetS, 'x', true);
				const x1 = uu.valToPos(t1 + r.offsetS, 'x', true);
				if (x1 < left || x0 > left + w) continue;
				c.fillStyle = ctx.token(tint, many ? (dark ? 0.45 : 0.3) : dark ? 0.3 : 0.14);
				c.fillRect(x0, top, Math.max(1, x1 - x0), ht);
				if (many) continue;
				c.fillStyle = ctx.token(tint, 0.7);
				if (x0 >= left) c.fillRect(Math.round(x0), top, Math.max(1, d), ht);
				const label = sig.label;
				const tw = c.measureText(label).width;
				const vis0 = Math.max(x0, left) + 6 * d;
				if (Math.min(x1, left + w) - vis0 > tw + 6 * d && vis0 > labelEnd) {
					c.fillStyle = ctx.token('paper', 0.92);
					c.fillRect(vis0 - 3 * d, top + 2 * d, tw + 6 * d, 15 * d);
					c.fillStyle = ctx.token('ink2');
					c.fillText(label, vis0, top + 4 * d);
					labelEnd = vis0 + tw + 8 * d;
				}
			}
		}
		c.fillStyle = ctx.token('ink2', 0.4);
		for (const s of r.run.sparge || []) {
			const x = Math.round(uu.valToPos(s[0] + r.offsetS, 'x', true));
			if (x < left || x > left + w) continue;
			c.fillRect(x, top + ht - 4 * d, Math.max(1, d), 4 * d);
		}
		c.restore();
	}

	function drawOverlays(uu) {
		const c = uu.ctx;
		const { left, top, width: w, height: ht } = uu.bbox;
		const d = dpr();
		c.save();
		c.beginPath();
		c.rect(left, top, w, ht);
		c.clip();
		// Match level guide.
		if (matchGuide !== null && Number.isFinite(matchGuide) && block.norm === 'raw') {
			const mm = ctx.report().matchMetric;
			if (built && (built.metric === mm || (built.metric === 'od*' && mm.startsWith('od')))) {
				const y = uu.valToPos(matchGuide, 'y', true);
				c.strokeStyle = ctx.token('ink');
				c.setLineDash([6 * d, 4 * d]);
				c.lineWidth = d;
				c.beginPath();
				c.moveTo(left, y);
				c.lineTo(left + w, y);
				c.stroke();
				c.setLineDash([]);
			}
		}
		drawGroups(uu, false);
		// Log entries the Log lane's pills switched on: a dashed vertical line each, in the run's colour (faults in red);
		// hovering names them in the tooltip.
		if (block.show.events) {
			const ents = logEntriesIn(curView[0], curView[1], true);
			if (ents.length <= 600) {
				c.lineWidth = d;
				c.setLineDash([3 * d, 3 * d]);
				for (const it of ents) {
					const x = Math.round(uu.valToPos(it.x, 'x', true)) + 0.5;
					c.strokeStyle = it.entry.cat === 'fault' ? ctx.token('bad', 0.7) : ctx.colourOf(it.runId, 0.45);
					c.beginPath();
					c.moveTo(x, top);
					c.lineTo(x, top + ht);
					c.stroke();
				}
				c.setLineDash([]);
			}
		}
		if (clipped.length && !block.y) {
			// Clipped spikes: a small caret pointing up at the top edge.
			c.fillStyle = ctx.token('ink2');
			for (const x of clipped) {
				const px = uu.valToPos(x, 'x', true);
				c.beginPath();
				c.moveTo(px, top + 1 * d);
				c.lineTo(px - 4 * d, top + 6 * d);
				c.lineTo(px + 4 * d, top + 6 * d);
				c.closePath();
				c.fill();
			}
		}
		// Growth fits: thicker segment over the window and a dashed tangent (exponential at mu through the window middle).
		// Fits are keyed by run, series and transform, so a fit never lands on another measure's line.
		if (built && (tempFits.size || (block.show.fit && autoFits.size))) {
			for (const line of built.lines) {
				const temp = tempFits.get(line.runId);
				let f = temp && (temp.key ? temp.key === line.key : line.primary) ? temp.fit : null;
				if (!f && block.show.fit && line.primary) f = autoFits.get(fitKey(line));
				if (!f || !Number.isFinite(f.t0S) || !Number.isFinite(f.t1S)) continue;
				drawFit(uu, c, line, f, d);
			}
		}
		c.restore();
	}

	function drawFit(uu, c, line, f, d) {
		const tr = line.tr;
		const arr = tr.sm || tr.v;
		const [i0, i1] = S.range(tr.t, f.t0S, f.t1S);
		if (i1 - i0 < 2) return;
		const dec = S.decimate(tr.t, arr, f.t0S, f.t1S, Math.max(10, Math.round(plotW())));
		c.strokeStyle = ctx.colourOf(line.runId);
		c.lineWidth = 4 * d;
		c.lineCap = 'round';
		c.beginPath();
		let started = false;
		for (let i = 0; i < dec.t.length; i++) {
			const v = dec.v[i];
			if (!Number.isFinite(v) || (block.scale === 'log' && v <= 0)) { started = false; continue; }
			const x = uu.valToPos(dec.t[i] + line.offsetS, 'x', true);
			const y = uu.valToPos(v, 'y', true);
			if (started) c.lineTo(x, y);
			else { c.moveTo(x, y); started = true; }
		}
		c.stroke();
		const mu = f.mu;
		if (!Number.isFinite(mu) || block.norm === 'delta' || block.norm === 'unit') return;
		const tm = (f.t0S + f.t1S) / 2;
		const mid = [];
		for (let i = i0; i < i1; i++) if (Math.abs(tr.t[i] - tm) <= (f.t1S - f.t0S) / 8 && Number.isFinite(arr[i])) mid.push(arr[i]);
		if (!mid.length) return;
		mid.sort((p, q) => p - q);
		const vm = mid[mid.length >> 1];
		if (!(vm > 0)) return;
		const ext = (f.t1S - f.t0S) * 0.6;
		c.lineWidth = 1.25 * d;
		c.strokeStyle = ctx.token('ink');
		c.setLineDash([5 * d, 4 * d]);
		c.beginPath();
		for (let k = 0; k <= 40; k++) {
			const t = f.t0S - ext + ((f.t1S - f.t0S + 2 * ext) * k) / 40;
			const v = vm * Math.exp((mu * (t - tm)) / 3600);
			const x = uu.valToPos(t + line.offsetS, 'x', true);
			const y = uu.valToPos(v, 'y', true);
			if (k) c.lineTo(x, y);
			else c.moveTo(x, y);
		}
		c.stroke();
		c.setLineDash([]);
	}

	async function computeFits() {
		if (!statsMod) {
			try {
				statsMod = await import('../core/stats.js');
			} catch {
				statsMod = false;
			}
		}
		if (!statsMod || !statsMod.growth || !built) return;
		let changed = false;
		for (const line of built.lines) {
			if (!line.primary || autoFits.has(fitKey(line))) continue;
			let fit = null;
			try {
				// The same window rule as the Numbers block: the whole run less its logged set-up time.
				const run = ctx.run(line.runId);
				const win = statsWindow(run, line.series, { window: 'all' });
				const gr = S.seriesOf(run, 'gr');
				const g = statsMod.growth(line.series.t, line.series.v, { aS: win.aS, bS: win.bS, maskS: S.artefactMask(run), gr: gr ? { tS: gr.t, v: gr.v } : undefined });
				if (g && g.mu && Number.isFinite(g.mu.value)) fit = { t0S: g.mu.t0S, t1S: g.mu.t1S, mu: g.mu.value };
			} catch (e) {
				console.warn('growth fit failed', e);
			}
			autoFits.set(fitKey(line), fit);
			if (fit) changed = true;
		}
		if (changed && u) u.redraw(false);
	}

	// ----- DOM overlays that follow the scale -----
	function placeAxisHits() {
		const top = plotHost.offsetTop + plotT();
		Object.assign(yHit.style, { left: '0px', top: `${top}px`, width: `${Math.max(24, plotL() - 2)}px`, height: `${plotH()}px` });
		Object.assign(xHit.style, { left: `${plotL()}px`, top: `${top + plotH() + 1}px`, width: `${plotW()}px`, height: '28px' });
		const hasY2 = !!(u && u.axes.some((a) => a.scale === 'y2'));
		y2Hit.hidden = !hasY2;
		if (hasY2) Object.assign(y2Hit.style, { left: `${plotL() + plotW() + 2}px`, top: `${top}px`, width: '50px', height: `${plotH()}px` });
	}

	/** The axis settings popover: range, scale, and grid lines (major and minor). which: 'y' | 'y2' | 'x'. */
	function openAxis(which) {
		const fmtN = (v) => (Number.isFinite(v) ? String(+v.toPrecision(4)) : '');
		const clock = ctx.report().align === 'clock';
		const row = (label, input) => h('label', { class: 'field ax-f' }, h('span', null, label), input);
		const num = (v, lbl) => h('input', { type: 'number', step: 'any', class: 'inp inp-num', value: v, 'aria-label': lbl });
		const msgEl = h('p', { class: 'ls-msg', 'aria-live': 'polite' });
		const bad = (t) => { msgEl.textContent = t; msgEl.className = 'ls-msg is-bad'; };
		// Grid lines: the same controls on every axis; applied with the rest on Apply.
		const g0 = gridCfg(which, which !== 'y2');
		const gMajor = h('input', { type: 'checkbox', checked: g0.major });
		const gMinor = h('input', { type: 'checkbox', checked: g0.minor });
		const gStep = num(g0.step ? String(g0.step) : '', which === 'x' ? 'Major spacing (hours)' : 'Major spacing');
		gStep.placeholder = 'auto';
		gStep.min = '0';
		const gN = h('select', { class: 'sel', 'aria-label': 'Minor lines per major gap' }, ...[2, 4, 5, 10].map((n) => h('option', { value: String(n) }, String(n))));
		gN.value = String([2, 4, 5, 10].includes(g0.minorN) ? g0.minorN : 5);
		const gDash = h('select', { class: 'sel', 'aria-label': 'Line type' }, h('option', { value: '0' }, 'Solid'), h('option', { value: '1' }, 'Dashed'), h('option', { value: '2' }, 'Dotted'));
		gDash.value = String(g0.dash);
		const gCol = h('select', { class: 'sel', 'aria-label': 'Line colour' }, h('option', { value: '0' }, 'Faint'), h('option', { value: '1' }, 'Grey'), h('option', { value: '2' }, 'Blue'));
		gCol.value = String(g0.colour);
		const gridBox = h('fieldset', { class: 'ax-grid' }, h('legend', null, 'Grid lines'),
			h('div', { class: 'ax-checks' }, h('label', null, gMajor, ' Major'), h('label', null, gMinor, ' Minor')),
			row(which === 'x' ? 'Major every (h)' : 'Major every', gStep), row('Minor per gap', gN), row('Line', gDash), row('Colour', gCol));
		const gridValue = () => {
			const st = gStep.value === '' ? null : Number(gStep.value);
			if (st !== null && !(st > 0)) return { error: 'Spacing must be above 0 (or empty for automatic)' };
			return { major: gMajor.checked, minor: gMinor.checked, step: st, minorN: Number(gN.value), dash: Number(gDash.value), colour: Number(gCol.value) };
		};
		const withGrid = (patch) => {
			const gv = gridValue();
			if (gv.error) { bad(gv.error); return null; }
			return { ...patch, grid: { ...(block.grid || {}), [which]: gv } };
		};
		const commit = (patch) => { if (!patch) return; ctx.commit(patchBlock(ctx.report(), block.id, patch)); closePopover(); };
		const set = h('button', { type: 'submit', class: 'btn btn-sm btn-primary' }, 'Apply');
		let body;
		if (which === 'y' || which === 'y2') {
			const cur = which === 'y' ? curY : y2Range || [0, 1];
			const lo = num(fmtN(cur[0]), 'Minimum');
			const hi = num(fmtN(cur[1]), 'Maximum');
			const field = which === 'y' ? 'y' : 'y2';
			const auto = h('button', { type: 'button', class: 'btn btn-sm', title: 'Fit the axis to the readings again', onclick: () => commit(withGrid({ [field]: null })) }, 'Auto');
			const scale = h('select', { class: 'sel', 'aria-label': 'Scale' }, h('option', { value: 'linear' }, 'Linear'), h('option', { value: 'log' }, 'Log'));
			scale.value = block.scale;
			scale.addEventListener('change', () => { ctx.commit(patchBlock(ctx.report(), block.id, { scale: scale.value, y: null })); closePopover(); });
			const right = (block.extra || []).filter((e) => e.axis === 'r').map((e) => S.metricLabel(e.metric).label).join(', ');
			body = h('form', { class: 'ax-pop' }, h('b', null, which === 'y' ? 'Left axis' : `Right axis${right ? `: ${right}` : ''}`), row('Minimum', lo), row('Maximum', hi),
				which === 'y' ? row('Scale', scale) : null, gridBox,
				which === 'y' ? h('p', { class: 'muted ax-note' }, 'To zoom a box: drag across the chart in two directions.') : null, msgEl, h('div', { class: 'rs-actions' }, auto, set));
			body.addEventListener('submit', (e) => {
				e.preventDefault();
				const a = Number(lo.value);
				const b2 = Number(hi.value);
				if (!(lo.value !== '' && hi.value !== '' && Number.isFinite(a) && Number.isFinite(b2) && b2 > a)) return bad('Minimum must be below maximum');
				if (which === 'y' && block.scale === 'log' && a <= 0) return bad('A log scale needs a minimum above 0');
				// Unchanged numbers keep the axis automatic (so changing only the grid does not freeze the range).
				const same = fmtN(cur[0]) === lo.value && fmtN(cur[1]) === hi.value;
				commit(withGrid(same ? {} : { [field]: [a, b2] }));
			});
		} else {
			const full = ctx.fullRange();
			// From and To: clock times (UTC) when the axis shows the clock, else hours since each run's zero.
			const pad = (k) => String(k).padStart(2, '0');
			const toLocal = (sec) => { const d = new Date(sec * 1000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
			const fromLocal = (v) => { const ms = Date.parse(`${v}:00Z`); return Number.isFinite(ms) ? ms / 1000 : NaN; };
			const tIn = (v, lbl) => clock ? h('input', { type: 'datetime-local', class: 'inp', value: toLocal(v), 'aria-label': `${lbl} (UTC)`, step: '60' }) : num(fmtN(v / 3600), `${lbl} (hours)`);
			const lo = tIn(curView[0], 'From');
			const hi = tIn(curView[1], 'To');
			const read = (inp) => (clock ? fromLocal(inp.value) : inp.value === '' ? NaN : Number(inp.value) * 3600);
			const mins = num('60', 'Minutes');
			mins.min = '1';
			const go = (r, patch = null) => {
				if (patch) ctx.commit(patchBlock(ctx.report(), block.id, patch));
				ctx.setRange([Math.max(full[0], r[0]), Math.min(full[1], r[1])]);
				closePopover();
			};
			const first = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => { const m = Number(mins.value); if (m > 0) go([full[0], full[0] + m * 60]); } }, 'First');
			const last = h('button', { type: 'button', class: 'btn btn-sm', title: 'The last minutes of the data loaded (see “Data pulled” at the foot of the page)', onclick: () => { const m = Number(mins.value); if (m > 0) go([full[1] - m * 60, full[1]]); } }, 'Last');
			const auto = h('button', { type: 'button', class: 'btn btn-sm', title: 'Show the whole run', onclick: () => go(full) }, 'Auto');
			body = h('form', { class: 'ax-pop' }, h('b', null, 'Time axis'),
				row(clock ? 'From (UTC)' : 'From (h)', lo), row(clock ? 'To (UTC)' : 'To (h)', hi),
				h('div', { class: 'ax-mins' }, first, mins, h('span', null, 'minutes'), last), gridBox,
				msgEl, h('div', { class: 'rs-actions' }, auto, set));
			body.addEventListener('submit', (e) => {
				e.preventDefault();
				const a = read(lo);
				const b2 = read(hi);
				if (!(Number.isFinite(a) && Number.isFinite(b2) && b2 > a)) return bad('“From” must be before “To”');
				const p = withGrid({});
				if (p) go([a, b2], p);
			});
		}
		popover(which === 'y' ? yHit : which === 'y2' ? y2Hit : xHit, body, { label: which === 'y' ? 'Left axis settings' : which === 'y2' ? 'Right axis settings' : 'Time axis settings', cls: 'pop-run', trap: true });
	}

	function afterScale() {
		if (!u) return;
		placeAxisHits();
		placeCursor();
		placeEndLabels();
		placeMeasure();
		updateLanes();
		updateResetPill();
	}

	const cursorLine = h('div', { class: 'chart-cursor', hidden: true });
	const marquee = h('div', { class: 'chart-marquee', hidden: true }, h('span', { class: 'chart-marquee-t' }));
	const span = h('div', { class: 'chart-span', hidden: true });
	const resetPill = h('button', { type: 'button', class: 'pill chart-reset', hidden: true, onclick: () => resetZoom() }, 'Reset zoom');
	// Single-pointer ways to zoom and measure (no drag needed): shown on hover and focus, always on touch screens.
	const toolBtn = (name, text, fn, extra = {}) => h('button', { type: 'button', class: 'ct-b', 'aria-label': text, title: text, onclick: fn, ...extra }, ctx.widgets.icon(name, 16));
	const zoomInB = toolBtn('plus', 'Zoom in', () => zoomBy(0.5));
	const zoomOutB = toolBtn('minus', 'Zoom out', () => zoomBy(2));
	const measureB = h('button', { type: 'button', class: 'ct-b ct-measure', 'aria-pressed': 'false', title: 'Measure: click the start, then the end', onclick: () => (mMode ? endMeasureMode(true) : startMeasureMode()) },
		rulerIcon(), h('span', null, 'Measure'));
	const tools = h('div', { class: 'chart-tools', role: 'group', 'aria-label': 'Chart tools' }, zoomOutB, zoomInB, measureB, resetPill);
	const hint = h('div', { class: 'chart-hint', hidden: true });
	let mMode = null; // measure mode: { aS: null | start x }

	function bindOver() {
		const over = u.over;
		over.classList.add('chart-over');
		over.append(span, cursorLine, marquee);
		if (!tools.isConnected) yCap.after(tools, hint);
		over.addEventListener('pointerdown', onDown);
		over.addEventListener('pointermove', onMove);
		over.addEventListener('pointerup', onUp);
		over.addEventListener('pointercancel', onCancel);
		over.addEventListener('pointerleave', onLeave);
		over.addEventListener('dblclick', () => resetZoom());
		over.addEventListener('wheel', onWheel, { passive: false });
		over.addEventListener('contextmenu', (e) => { if (gesture && gesture.type === 'measure') e.preventDefault(); });
	}

	function placeCursor() {
		const x = ctx.cursorX();
		if (x === null || !u || x < curView[0] || x > curView[1]) {
			cursorLine.hidden = true;
			tip.hidden = true;
			return;
		}
		cursorLine.hidden = false;
		cursorLine.style.transform = `translateX(${Math.round(xToPx(x))}px)`;
		if (tipOn) showTip(x);
		else tip.hidden = true;
	}

	function tolS() {
		return Math.max(((curView[1] - curView[0]) / Math.max(1, plotW())) * 4, 30);
	}

	function cursorRows(x) {
		if (!built) return [];
		const rows = [];
		for (const line of built.lines) {
			const v = valueAt(line, x, tolS(), stepX(), GAP_PX * stepX());
			rows.push({ line, v });
		}
		rows.sort((p, q) => (Number.isFinite(q.v) ? q.v : -Infinity) - (Number.isFinite(p.v) ? p.v : -Infinity));
		return rows;
	}

	function rowName(line) {
		return S.midTruncate(line.name, 32);
	}

	/** End-of-line label: the line's own name (experiment, measure, or both), shortened. */
	function endName(line) {
		return S.midTruncate(line.short || line.name, 18);
	}

	const oneRun = () => !!built && new Set(built.lines.map((l) => l.runId)).size === 1;

	function showTip(x) {
		const all = cursorRows(x);
		const rows = all.filter((r) => Number.isFinite(r.v));
		if (!all.length) {
			tip.hidden = true;
			return;
		}
		const head = ctx.fmt.xLong(x);
		if (isPhone()) {
			tip.hidden = true;
			ctx.showReadout({ head, rows: rows.map((r) => ({ colour: lineColour(r.line), name: rowName(r.line), value: ctx.fmt.num(r.v) })) });
			return;
		}
		clear(tip);
		tip.append(h('div', { class: 'tip-head' }, head));
		if (!rows.length) tip.append(h('div', { class: 'tip-head' }, 'No readings here'));
		for (const r of rows) {
			tip.append(h('div', { class: 'tip-row' },
				h('span', { class: `stroke dash${r.line.angleIdx % 4}`, style: { borderColor: lineColour(r.line) } }),
				h('b', { class: 'tip-v' }, ctx.fmt.num(r.v)),
				h('span', { class: 'tip-n' }, rowName(r.line))));
		}
		if (block.show.events) {
			const tol = Math.max(tolS(), stepX() * 6);
			const near = logEntriesIn(x - tol, x + tol, true);
			for (const it of near.slice(0, 4)) {
				tip.append(h('div', { class: `tip-ev ${it.entry.cat === 'fault' ? 'is-fault' : ''}` },
					h('span', { class: 'tip-ev-t' }, ctx.fmt.x(it.x)),
					h('span', null, it.entry.msg.length > 140 ? it.entry.msg.slice(0, 137) + '…' : it.entry.msg)));
			}
			if (near.length > 4) tip.append(h('div', { class: 'tip-ev muted' }, `and ${near.length - 4} more log entries here`));
		}
		tip.hidden = false;
		const px = xToPx(x) + plotL();
		const tw = tip.offsetWidth;
		const th = tip.offsetHeight;
		let left = px + 14;
		if (left + tw > root.clientWidth - 4) left = px - tw - 14;
		let top = (ptrY === null ? 20 : ptrY + plotT()) - th / 2;
		top = Math.max(plotT(), Math.min(top, plotT() + plotH() - th));
		tip.style.transform = `translate(${Math.max(0, left)}px, ${top + plotHost.offsetTop}px)`;
	}

	/** Log entries of the chosen categories between two x values (aligned seconds), for the plotted runs. */
	function logEntriesIn(x0, x1, onlyShown = true) {
		const cats = ctx.eventCats ? ctx.eventCats() : [];
		const on = shownFor(id);
		const out = [];
		for (const r of ctx.visibleRuns()) {
			if (opts.runIds && !opts.runIds.includes(r.ref.id)) continue;
			for (const entry of r.run.log || []) {
				if (!cats.includes(entry.cat)) continue;
				if (onlyShown && !on.has(entryKey(r.ref.id, entry))) continue;
				const x = entry.t + r.offsetS;
				if (x >= x0 && x <= x1) out.push({ x, runId: r.ref.id, entry });
			}
		}
		return out.sort((a, b) => a.x - b.x);
	}

	function placeEndLabels() {
		clear(endLabels);
		if (!built || !endLabelsOn() || !u) return;
		const items = [];
		for (const line of built.lines) {
			if (line.y2 || (!line.primary && built.lines.length > 8)) continue;
			const tr = line.tr;
			const arr = tr.sm || tr.v;
			const [i0, i1] = S.range(tr.t, curView[0] - line.offsetS, curView[1] - line.offsetS);
			let v = NaN;
			for (let i = i1 - 1; i >= i0 && i > i1 - 400; i--) if (Number.isFinite(arr[i]) && !(block.scale === 'log' && arr[i] <= 0)) { v = arr[i]; break; }
			if (!Number.isFinite(v)) continue;
			const y = u.valToPos(v, 'y');
			if (y < 0 || y > plotH()) continue;
			items.push({ line, y });
		}
		items.sort((p, q) => p.y - q.y);
		const gap = 17;
		for (let i = 1; i < items.length; i++) if (items[i].y - items[i - 1].y < gap) items[i].y = items[i - 1].y + gap;
		const over = items.length ? items[items.length - 1].y - (plotH() + 6) : 0;
		if (over > 0) for (const it of items) it.y -= over;
		const left = plotL() + plotW() + 8;
		for (const it of items) {
			endLabels.append(h('div', { class: 'end-label', style: { transform: `translate(${left}px, ${it.y + plotT() + plotHost.offsetTop - 8}px)` } },
				h('span', { class: `stroke dash${it.line.angleIdx % 4}`, style: { borderColor: lineColour(it.line) } }),
				h('span', { class: 'end-name', title: it.line.name }, endName(it.line))));
		}
	}

	function updateResetPill() {
		resetPill.hidden = !(ctx.isZoomed() || block.y);
		tools.classList.toggle('is-zoomed', !resetPill.hidden);
		zoomOutB.disabled = !ctx.isZoomed();
		zoomInB.disabled = curView[1] - curView[0] <= MIN_SPAN_S * 1.01;
		const top = `${plotHost.offsetTop + plotT() + 8}px`;
		tools.style.left = `${Math.max(plotL(), plotL() + plotW() - tools.offsetWidth - 8)}px`;
		tools.style.top = top;
		hint.style.left = `${plotL() + 8}px`;
		hint.style.top = top;
	}

	/** Zoom about the cursor (when it is in view) or the middle: factor 0.5 halves the span, 2 doubles it. */
	function zoomBy(factor) {
		const cx = ctx.cursorX();
		const x = cx !== null && cx >= curView[0] && cx <= curView[1] ? cx : (curView[0] + curView[1]) / 2;
		ctx.setRange(zoomAt(curView, ctx.fullRange(), x, factor, MIN_SPAN_S));
	}

	// ----- measure mode: click (tap) the start, then the end; Escape cancels -----
	function startMeasureMode() {
		closeCard();
		mMode = { aS: null };
		measureB.setAttribute('aria-pressed', 'true');
		root.classList.add('is-measuring');
		const touch = window.matchMedia('(pointer: coarse)').matches;
		hint.textContent = touch ? 'Tap the start, then the end' : 'Click the start, then the end';
		hint.hidden = false;
		ctx.announce(`Measure: ${hint.textContent.toLowerCase()}. Escape cancels.`);
	}

	function endMeasureMode(cancel) {
		if (!mMode) return;
		mMode = null;
		measureB.setAttribute('aria-pressed', 'false');
		root.classList.remove('is-measuring');
		hint.hidden = true;
		if (cancel) {
			if (!measureCard) {
				measure = null;
				placeMeasure();
			}
			ctx.announce('Measure cancelled');
		}
	}

	function measurePick(x) {
		if (mMode.aS === null) {
			mMode.aS = x;
			measure = { aS: x, bS: x };
			span.hidden = false;
			span.style.transform = `translateX(${xToPx(x)}px)`;
			span.style.width = '2px';
			hint.textContent = hint.textContent.replace(/^(Tap|Click) the start, then/, '$1');
			ctx.announce(`Start at ${ctx.fmt.xLong(x)}. Now the end.`);
			return;
		}
		if (Math.abs(x - mMode.aS) < stepX()) return; // the same spot twice: still waiting for the end
		const a = mMode.aS;
		endMeasureMode(false);
		finishMeasure(a, x);
	}

	function resetZoom() {
		let r = ctx.report();
		if (block.y) r = patchBlock(r, block.id, { y: null });
		ctx.commit({ ...r, x: null });
	}

	// ----- measure -----
	function placeMeasure() {
		if (!measure) {
			span.hidden = true;
			return;
		}
		const a = Math.max(0, xToPx(measure.aS));
		const b = Math.min(plotW(), xToPx(measure.bS));
		span.hidden = b <= a;
		span.style.transform = `translateX(${a}px)`;
		span.style.width = `${Math.max(0, b - a)}px`;
		if (measureCard) placeCard();
	}

	function measureLines() {
		return built ? built.lines.map((l) => ({ runId: l.runId, key: l.key, name: rowName(l), colour: lineColour(l), offsetS: l.offsetS, t: l.tr.t, v: l.tr.v, raw: l.series.v })) : [];
	}

	function finishMeasure(aS, bS) {
		if (bS < aS) [aS, bS] = [bS, aS];
		if (bS - aS < 1) return;
		measure = { aS, bS };
		openCard();
		placeMeasure();
		ctx.emit('measure', { aS, bS, a: aS / 3600, b: bS / 3600, blockId: block.id });
	}

	function openCard() {
		closeCard(false);
		const body = h('div', { class: 'mcard-body' });
		const { aS, bS } = measure;
		const head = h('div', { class: 'mcard-head' },
			h('span', null, `${ctx.fmt.x(aS)} → ${ctx.fmt.x(bS)}`),
			h('span', { class: 'muted' }, ctx.fmt.dur(bS - aS)));
		const actions = h('div', { class: 'mcard-actions' },
			h('button', { type: 'button', class: 'btn btn-sm', onclick: () => { const m = measure; closeCard(); ctx.setRange([m.aS, m.bS]); } }, 'Zoom here'),
			h('button', { type: 'button', class: 'btn btn-sm', onclick: () => {
				const m = measure;
				closeCard();
				ctx.insertBlock('stats', { metric: built && built.metric !== 'od*' ? built.metric : 'od90', window: [m.aS / 3600, m.bS / 3600] }, block.id);
			} }, 'Add as numbers'),
			h('button', { type: 'button', class: 'ib ib-sm', 'aria-label': 'Close measurement', title: 'Close', onclick: () => closeCard() }, ctx.widgets.icon('close', 16)));
		measureCard = h('div', { class: 'mcard', role: 'group', 'aria-label': 'Measurement' }, head, body, actions);
		measureCard.addEventListener('keydown', (e) => {
			if (e.key === 'Escape') {
				e.stopPropagation();
				closeCard();
				root.focus();
			}
		});
		root.append(measureCard);
		const info = { aS, bS, lines: measureLines(), block, ctx };
		const custom = ctx.measure.renderer();
		try {
			if (custom) custom(body, info);
			else defaultMeasure(body, info);
		} catch (e) {
			console.error(e);
			defaultMeasure(body, info);
		}
		placeCard();
		ctx.announce(`Measured ${ctx.fmt.x(aS)} to ${ctx.fmt.x(bS)}`);
	}

	function placeCard() {
		if (!measureCard) return;
		const mid = (xToPx(Math.max(measure.aS, curView[0])) + xToPx(Math.min(measure.bS, curView[1]))) / 2 + plotL();
		const w = measureCard.offsetWidth;
		const left = Math.max(0, Math.min(root.clientWidth - w, mid - w / 2));
		measureCard.style.transform = `translate(${left}px, ${plotT() + plotHost.offsetTop + 8}px)`;
	}

	function closeCard(clearSpan = true) {
		if (measureCard) {
			const had = measureCard.contains(document.activeElement);
			measureCard.remove();
			measureCard = null;
			if (had) root.focus();
		}
		if (clearSpan) {
			measure = null;
			placeMeasure();
		}
	}

	// ----- pointer input -----
	let gesture = null;
	const touches = new Map();
	let wheelTimer = 0;
	let lastTap = null;

	const posIn = (e) => {
		const r = u.over.getBoundingClientRect();
		return { x: e.clientX - r.left, y: e.clientY - r.top };
	};

	function hover(e) {
		const p = posIn(e);
		ptrX = p.x;
		ptrY = p.y;
		tipOn = true;
		ctx.setCursor(pxToX(p.x), id);
	}

	function onDown(e) {
		if (!u) return;
		const p = posIn(e);
		if (e.pointerType === 'touch') {
			touches.set(e.pointerId, { x0: p.x, y0: p.y, x: p.x, y: p.y });
			u.over.setPointerCapture(e.pointerId);
			if (touches.size === 2) {
				clearTimeout(gesture && gesture.timer);
				const pts = [...touches.values()];
				gesture = { type: 'pinch', r0: curView.slice(), p0: [pts[0].x, pts[1].x] };
				return;
			}
			if (touches.size === 1 && mMode) {
				gesture = { type: 'mpick', x0: p.x, y0: p.y };
				return;
			}
			if (touches.size === 1) {
				gesture = { type: 'touch', x0: p.x, y0: p.y, t0: performance.now(), lock: null, r0: curView.slice() };
				gesture.timer = setTimeout(() => {
					if (gesture && gesture.type === 'touch' && !gesture.lock) {
						gesture.type = 'measure';
						gesture.lock = 'h';
						if (navigator.vibrate) navigator.vibrate(10);
						span.hidden = false;
						measure = null;
						drawDragSpan(p.x, p.x);
					}
				}, 350);
			}
			return;
		}
		if (e.button !== 0) return;
		u.over.setPointerCapture(e.pointerId);
		root.focus({ preventScroll: true, focusVisible: false }); // the ring is for keyboard focus only
		if (mMode) {
			gesture = { type: 'mpick', x0: p.x, y0: p.y };
			e.preventDefault();
			return;
		}
		closeCard();
		gesture = { type: e.shiftKey ? 'measure' : 'marquee', x0: p.x, y0: p.y, mode: null };
		e.preventDefault();
	}

	function onMove(e) {
		if (!u) return;
		const p = posIn(e);
		if (e.pointerType === 'touch') {
			const tp = touches.get(e.pointerId);
			if (!tp) return;
			tp.x = p.x;
			tp.y = p.y;
			if (!gesture) return;
			if (gesture.type === 'pinch' && touches.size >= 2) {
				const pts = [...touches.values()];
				const r = pinchRange(gesture.r0, ctx.fullRange(), gesture.p0, [pts[0].x, pts[1].x], plotW(), MIN_SPAN_S);
				ctx.setRange(r, { live: true });
				return;
			}
			if (gesture.type === 'mpick') {
				if (Math.hypot(p.x - gesture.x0, p.y - gesture.y0) > 12) gesture = null;
				return;
			}
			if (gesture.type === 'touch') {
				const dx = p.x - gesture.x0;
				const dy = p.y - gesture.y0;
				if (!gesture.lock && Math.hypot(dx, dy) > 10) {
					clearTimeout(gesture.timer);
					gesture.lock = Math.abs(dy) < Math.abs(dx) * 0.577 ? 'h' : 'v';
				}
				if (gesture.lock === 'h') {
					if (ctx.isZoomed()) {
						const r = panBy(gesture.r0, ctx.fullRange(), (-dx / plotW()) * (gesture.r0[1] - gesture.r0[0]));
						gesture.panned = true;
						ctx.setRange(r, { live: true });
					} else {
						tipOn = true;
						ptrY = p.y;
						ctx.setCursor(pxToX(p.x), id);
					}
				}
				return;
			}
			if (gesture.type === 'measure') drawDragSpan(gesture.x0, p.x);
			return;
		}
		if (!gesture || gesture.type === 'mpick') {
			hover(e);
			if (mMode && mMode.aS !== null) {
				const a = xToPx(mMode.aS);
				span.hidden = false;
				span.style.transform = `translateX(${Math.max(0, Math.min(a, p.x))}px)`;
				span.style.width = `${Math.max(2, Math.abs(p.x - a))}px`;
			}
			return;
		}
		const dx = p.x - gesture.x0;
		const dy = p.y - gesture.y0;
		if (gesture.type === 'measure') {
			drawDragSpan(gesture.x0, p.x);
			hover(e);
			return;
		}
		gesture.mode = marqueeMode(dx, dy);
		drawMarquee(gesture, p);
	}

	function drawDragSpan(x0, x1) {
		const a = Math.max(0, Math.min(x0, x1));
		const b = Math.min(plotW(), Math.max(x0, x1));
		span.hidden = false;
		span.style.transform = `translateX(${a}px)`;
		span.style.width = `${b - a}px`;
		gesture.x1 = x1;
	}

	function drawMarquee(g, p) {
		if (!g.mode) {
			marquee.hidden = true;
			return;
		}
		const x0 = Math.max(0, Math.min(g.x0, p.x));
		const x1 = Math.min(plotW(), Math.max(g.x0, p.x));
		const y0 = g.mode === 'x' ? 0 : Math.max(0, Math.min(g.y0, p.y));
		const y1 = g.mode === 'x' ? plotH() : Math.min(plotH(), Math.max(g.y0, p.y));
		marquee.hidden = false;
		Object.assign(marquee.style, { transform: `translate(${x0}px, ${y0}px)`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
		marquee.firstChild.textContent = `${ctx.fmt.x(pxToX(x0))} – ${ctx.fmt.x(pxToX(x1))}`;
		g.box = { x0, x1, y0, y1 };
	}

	function onUp(e) {
		if (!u) return;
		const p = posIn(e);
		if (e.pointerType === 'touch') {
			touches.delete(e.pointerId);
			if (!gesture) return;
			if (gesture.type === 'pinch') {
				if (touches.size < 2) {
					gesture = null;
					ctx.setRange(ctx.view());
				}
				return;
			}
			clearTimeout(gesture.timer);
			if (gesture.type === 'mpick') {
				gesture = null;
				if (mMode) measurePick(pxToX(p.x));
				return;
			}
			if (gesture.type === 'measure') {
				span.hidden = true;
				const g = gesture;
				gesture = null;
				finishMeasure(pxToX(g.x0), pxToX(g.x1 === undefined ? g.x0 : g.x1));
				return;
			}
			const g = gesture;
			gesture = null;
			if (g.panned) {
				ctx.setRange(ctx.view());
				return;
			}
			if (!g.lock) {
				const now = performance.now();
				if (lastTap && now - lastTap.t < 320 && Math.abs(lastTap.x - p.x) < 30) {
					lastTap = null;
					resetZoom();
					return;
				}
				lastTap = { t: now, x: p.x };
				tipOn = true;
				ptrY = p.y;
				ctx.setCursor(pxToX(p.x), id);
			}
			return;
		}
		if (!gesture) return;
		const g = gesture;
		gesture = null;
		marquee.hidden = true;
		if (g.type === 'mpick') {
			if (mMode) measurePick(pxToX(p.x));
			return;
		}
		if (g.type === 'measure') {
			span.hidden = true;
			finishMeasure(pxToX(g.x0), pxToX(g.x1 === undefined ? p.x : g.x1));
			return;
		}
		if (!g.mode || !g.box) {
			hover(e);
			return;
		}
		const r = clampRange([pxToX(g.box.x0), pxToX(g.box.x1)], ctx.fullRange(), MIN_SPAN_S);
		if (g.mode === 'xy') {
			const ya = u.posToVal(g.box.y1, 'y');
			const yb = u.posToVal(g.box.y0, 'y');
			let rep = patchBlock(ctx.report(), block.id, { y: [Math.min(ya, yb), Math.max(ya, yb)] });
			const x = ctx.units.toReport(r);
			ctx.commit({ ...rep, x });
		} else ctx.setRange(r);
	}

	function onCancel(e) {
		touches.delete(e.pointerId);
		if (gesture && gesture.type !== 'marquee') {
			clearTimeout(gesture.timer);
			if (gesture.panned || gesture.type === 'pinch') ctx.setRange(ctx.view());
			if (gesture.type === 'measure') span.hidden = !measure;
		}
		gesture = null;
		marquee.hidden = true;
	}

	function onLeave(e) {
		if (e.pointerType === 'touch' || gesture) return;
		tipOn = false;
		ptrY = null;
		if (ctx.cursorX() !== null) ctx.setCursor(null, id);
	}

	function onWheel(e) {
		const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
		if (e.ctrlKey || e.metaKey) {
			e.preventDefault();
			const p = posIn(e);
			const factor = Math.exp(e.deltaY * unit * 0.003);
			const r = zoomAt(ctx.view(), ctx.fullRange(), pxToX(p.x), factor, MIN_SPAN_S);
			ctx.setRange(r, { live: true });
		} else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && ctx.isZoomed()) {
			e.preventDefault();
			const v = ctx.view();
			ctx.setRange(panBy(v, ctx.fullRange(), (e.deltaX * unit / plotW()) * (v[1] - v[0])), { live: true });
		} else return;
		clearTimeout(wheelTimer);
		wheelTimer = setTimeout(() => ctx.setRange(ctx.view()), 280);
	}

	// ----- keyboard -----
	function stepX() {
		return (curView[1] - curView[0]) / Math.max(1, plotW());
	}

	function keyCursor(x) {
		const v = Math.max(curView[0], Math.min(curView[1], x));
		tipOn = true;
		ptrY = null;
		ctx.setCursor(v, id);
		const rows = cursorRows(v);
		ctx.announce(`${ctx.fmt.xLong(v)}. ${rows.map((r) => `${rowName(r.line)} ${Number.isFinite(r.v) ? ctx.fmt.num(r.v) : 'no value'}`).join(', ')}`);
	}

	function markers() {
		const xs = [];
		const cats = ctx.eventCats();
		for (const r of ctx.visibleRuns()) {
			if (opts.runIds && !opts.runIds.includes(r.ref.id)) continue;
			if (block.show.events) for (const e of r.run.log || []) if (cats.includes(e.cat)) xs.push(e.t + r.offsetS);
			if (block.show.media) {
				for (const m of ctx.media()) {
					if (m.runId !== r.ref.id) continue;
					const ms = m.atMs + (m.shiftS || 0) * 1000;
					xs.push((ms - r.run.t0Ms) / 1000 + r.offsetS);
				}
			}
		}
		return xs.filter(Number.isFinite).sort((a, b) => a - b);
	}

	function onKey(e) {
		if (e.target !== root) return;
		const x = ctx.cursorX() !== null && ctx.cursorX() >= curView[0] && ctx.cursorX() <= curView[1] ? ctx.cursorX() : (curView[0] + curView[1]) / 2;
		const k = e.key;
		const handled = () => { e.preventDefault(); e.stopPropagation(); };
		if (k === 'ArrowLeft' || k === 'ArrowRight') {
			handled();
			keyCursor(x + (k === 'ArrowLeft' ? -1 : 1) * stepX() * (e.shiftKey ? 10 : 1));
		} else if (k === 'Home') { handled(); keyCursor(curView[0]); }
		else if (k === 'End') { handled(); keyCursor(curView[1]); }
		else if (k === '+' || k === '=') { handled(); ctx.setRange(zoomAt(curView, ctx.fullRange(), x, 0.5, MIN_SPAN_S)); }
		else if (k === '-' || k === '_') { handled(); ctx.setRange(zoomAt(curView, ctx.fullRange(), x, 2, MIN_SPAN_S)); }
		else if (k === '0') { handled(); resetZoom(); }
		else if (k === 'm' || k === 'M') {
			handled();
			if (mMode) endMeasureMode(false);
			if (keyMeasureStart === null) {
				keyMeasureStart = x;
				measure = { aS: x, bS: x };
				closeCard(false);
				placeMeasure();
				ctx.announce('Measure started. Move the cursor and press M again.');
			} else {
				const a = keyMeasureStart;
				keyMeasureStart = null;
				finishMeasure(a, x);
				if (measureCard) measureCard.querySelector('button').focus();
			}
		} else if (k === 't' || k === 'T') {
			handled();
			if (opts.onToggleTable) opts.onToggleTable();
		} else if (k === 'PageUp' || k === 'PageDown') {
			handled();
			const xs = markers();
			const eps = stepX() / 2;
			const next = k === 'PageDown' ? xs.find((v) => v > x + eps) : [...xs].reverse().find((v) => v < x - eps);
			if (next !== undefined) {
				if (next < curView[0] || next > curView[1]) {
					const w = curView[1] - curView[0];
					ctx.setRange(clampRange([next - w / 2, next + w / 2], ctx.fullRange(), MIN_SPAN_S));
					curView = ctx.view();
				}
				keyCursor(next);
			}
		} else if (k === 'Enter') {
			handled();
			ctx.emit('chart:enter', { x, chartId: id, blockId: block.id, tolS: stepX() * 10, runIds: opts.runIds });
		} else if (k === 'Escape') {
			if (mMode) { handled(); endMeasureMode(true); }
			else if (!tip.hidden) { handled(); tipOn = false; tip.hidden = true; }
			else if (measureCard || measure) { handled(); keyMeasureStart = null; closeCard(); }
			else if (gesture) { handled(); gesture = null; marquee.hidden = true; }
		}
	}

	root.addEventListener('keydown', onKey);
	root.addEventListener('focus', () => {
		if (ctx.cursorX() === null) return;
		tipOn = true;
		placeCursor();
	});
	root.addEventListener('blur', () => {
		if (!root.matches(':hover')) {
			tipOn = false;
			tip.hidden = true;
		}
	});
	// Escape anywhere: ends a drag or measure mode, and hides this chart's tooltip (until the pointer moves again).
	const onEsc = (e) => {
		if (e.key !== 'Escape') return;
		if (gesture && gesture.type === 'marquee') {
			gesture = null;
			marquee.hidden = true;
		}
		if (mMode && e.target !== root) endMeasureMode(true);
		if (!tip.hidden && e.target !== root) {
			tipOn = false;
			tip.hidden = true;
		}
	};
	window.addEventListener('keydown', onEsc);

	// ----- screen-reader summary -----
	function describe() {
		if (!built) return;
		const runs = [...new Set(built.lines.map((l) => l.name))];
		const label = yLabel(block, built.metric);
		root.setAttribute('aria-label', `${block.title || label} chart`);
		desc.textContent = `${label} for ${runs.length} run${runs.length === 1 ? '' : 's'}${runs.length ? ` (${runs.join(', ')})` : ''}, from ${ctx.fmt.x(curView[0])} to ${ctx.fmt.x(curView[1])}. Arrow keys move the cursor, plus and minus zoom, M measures, T shows a table.`;
	}

	// ----- lanes -----
	function laneView() {
		return {
			x0: curView[0], x1: curView[1], widthPx: plotW(), xToPx, pxToX,
			runs: ctx.visibleRuns().filter((r) => !opts.runIds || opts.runIds.includes(r.ref.id)),
			block, chartId: id, ctx,
		};
	}

	function updateLanes() {
		if (!u) return;
		const v = laneView();
		const defs = lanesFor(v);
		const key = defs.map((d) => d.name).join('|') + '|' + plotL() + '|' + plotW();
		lanesHost.style.paddingLeft = `${plotL()}px`;
		lanesHost.style.width = `${plotL() + plotW()}px`;
		if (key !== laneKey) {
			for (const l of laneInst) l.inst.destroy && l.inst.destroy();
			clear(lanesHost);
			laneInst = defs.map((d) => {
				const lel = h('div', { class: `lane lane-${d.name}`, style: { height: `${d.height}px` } });
				lanesHost.append(lel);
				let inst;
				try {
					inst = d.create(lel, v) || {};
				} catch (e) {
					console.error(e);
					inst = {};
				}
				return { d, inst };
			});
			laneKey = key;
		} else {
			for (const l of laneInst) {
				try {
					l.inst.update && l.inst.update(v);
				} catch (e) {
					console.error(e);
				}
			}
		}
	}
	const offLanes = onLanesChanged(() => { laneKey = ''; updateLanes(); });
	const offLogLines = onLogLines((cid) => { if (cid === id && u) u.redraw(false, false); });

	// ----- subscriptions -----
	let rafId = 0;
	const schedule = () => {
		if (rafId) return;
		rafId = requestAnimationFrame(() => {
			rafId = 0;
			render();
		});
	};
	const offs = [
		ctx.on('report', () => schedule()),
		ctx.on('runs', () => schedule()),
		ctx.on('range', ({ live }) => {
			if (live && u) {
				curView = ctx.view();
				u.setScale('x', { min: curView[0], max: curView[1] });
			} else schedule();
		}),
		ctx.on('cursor', ({ origin }) => {
			if (origin !== id) {
				tipOn = false;
				if (!isPhone()) tip.hidden = true;
			}
			placeCursor();
		}),
		ctx.on('hoverRun', () => { if (u) { u.redraw(false); } }),
		ctx.on('theme', () => { themeKey++; structKey = ''; schedule(); }),
		ctx.on('eventCats', () => updateLanes()),
		ctx.on('media', () => { laneKey = ''; updateLanes(); }),
		ctx.on('fit:show', ({ runId, fit, key }) => api.showFit(runId, fit, key)),
		ctx.on('matchGuide', ({ level }) => { matchGuide = level; if (u) u.redraw(false); }),
	];

	let lastW = 0;
	const ro = new ResizeObserver(() => {
		const w = root.clientWidth;
		if (!w || w === lastW) return;
		lastW = w;
		if (u) {
			const needsStruct = endLabelsOn() !== JSON.parse(structKey || '[0,0,0,0,false]')[4];
			if (needsStruct) structKey = '';
			else u.setSize({ width: w, height: height() });
		}
		schedule();
	});
	ro.observe(root);

	const api = {
		el: root,
		id,
		update(b) {
			const prev = block;
			block = b;
			if (prev.show.fit !== b.show.fit || prev.norm !== b.norm || prev.smoothS !== b.smoothS || prev.metric !== b.metric) {
				autoFits.clear();
				tempFits.clear();
			}
			schedule();
		},
		destroy() {
			destroyed = true;
			cancelAnimationFrame(rafId);
			offs.forEach((f) => f());
			offLanes();
			offLogLines();
			forgetLogLines(id);
			ro.disconnect();
			window.removeEventListener('keydown', onEsc);
			for (const l of laneInst) l.inst.destroy && l.inst.destroy();
			if (u) u.destroy();
			root.remove();
		},
		showFit(runId, fit, key = null) {
			if (fit) tempFits.set(runId, { fit, key });
			else tempFits.delete(runId);
			if (u) u.redraw(false);
		},
		setSharedY(r) {
			const same = (r === sharedY) || (r && sharedY && r[0] === sharedY[0] && r[1] === sharedY[1]);
			if (same) return;
			sharedY = r;
			if (!u) return;
			curY = yRange();
			u.setScale('y', { min: curY[0], max: curY[1] });
		},
		yExtent: () => dataY,
		/** The y scale as drawn and how many spikes are marked clipped at its top (tests read these). */
		yScale: () => curY.slice(),
		clippedCount: () => clipped.length,
		focus: () => root.focus(),
		zoomIn: () => zoomBy(0.5),
		zoomOut: () => zoomBy(2),
		resetZoom: () => resetZoom(),
		measureMode: () => startMeasureMode(),
		isMeasuring: () => !!mMode,
		lines: () => (built ? built.lines : []),
		/** The x tick labels as drawn (the canvas holds them; tests read them here). */
		xTicks: () => (u && u.axes[0] && u.axes[0]._values ? u.axes[0]._values.slice() : []),
		metric: () => (built ? built.metric : resolveMetric(ctx, block)),
		/** The plot as a PNG with its title and legend. */
		toPng(title, legend = []) {
			return new Promise((resolve) => {
				const d = dpr();
				const src = u.ctx.canvas;
				const headH = 64 * d;
				const cv = document.createElement('canvas');
				cv.width = src.width + 24 * d;
				cv.height = src.height + headH + 16 * d;
				const c = cv.getContext('2d');
				c.fillStyle = ctx.token('bg');
				c.fillRect(0, 0, cv.width, cv.height);
				c.fillStyle = ctx.token('ink');
				c.font = `600 ${17 * d}px Arial, sans-serif`;
				c.textBaseline = 'top';
				c.fillText(title, 12 * d, 10 * d);
				c.font = `${12 * d}px Arial, sans-serif`;
				let x = 12 * d;
				for (const it of legend) {
					c.fillStyle = it.colour;
					c.beginPath();
					c.arc(x + 5 * d, 40 * d, 4.5 * d, 0, Math.PI * 2);
					c.fill();
					c.fillStyle = ctx.token('ink');
					c.fillText(it.name, x + 14 * d, 33 * d);
					x += c.measureText(it.name).width + 32 * d;
				}
				c.fillStyle = ctx.token('ink2');
				c.fillText(yCap.textContent, 12 * d, 50 * d);
				c.drawImage(src, 12 * d, headH);
				for (const lab of endLabels.children) {
					// End labels are DOM; redraw them as text.
					const m = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(lab.style.transform);
					if (!m) continue;
					c.fillStyle = ctx.token('ink');
					c.fillText(lab.textContent, (+m[1] + 14) * d + 12 * d, headH + (+m[2] - plotHost.offsetTop + 1) * d);
				}
				cv.toBlob((b) => resolve(b), 'image/png');
			});
		},
	};
	root.labChart = api;
	schedule();
	return api;
}

/** A dash that reads as "no value". */
export function noValue() {
	return h('span', { 'aria-label': 'no value', role: 'img' }, '–');
}

/** A small ruler icon (the Measure tool). */
function rulerIcon() {
	const svg = h('svg:svg', { viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false', class: 'icon' });
	svg.append(h('svg:path', { d: 'M4 8h16v8H4zM8 8v3M12 8v4M16 8v3', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
	return svg;
}

/** Change, slope per hour and doubling time over [aS, bS] for each line (the measure card without stats.js). */
export function defaultMeasure(el, { aS, bS, lines, ctx }) {
	const table = h('table', { class: 'mtable' },
		h('thead', null, h('tr', null, h('th', { scope: 'col' }, h('span', { class: 'sr-only' }, 'Run')), h('th', { scope: 'col' }, 'Change'), h('th', { scope: 'col' }, 'Per hour'), h('th', { scope: 'col' }, 'Doubles in'))));
	const tb = h('tbody');
	for (const l of lines) {
		const m = spanStats(l.t, l.v, aS - l.offsetS, bS - l.offsetS, l.raw);
		tb.append(h('tr', null,
			h('th', { scope: 'row' }, h('span', { class: 'dot', style: { background: l.colour } }), l.name),
			h('td', null, m ? (m.change >= 0 ? '+' : '') + ctx.fmt.num(m.change) : noValue()),
			h('td', null, m ? (m.slope >= 0 ? '+' : '') + ctx.fmt.num(m.slope) : noValue()),
			h('td', null, m && m.doubling ? ctx.fmt.hours(m.doubling) : noValue())));
	}
	table.append(tb);
	el.append(table);
}

/**
 * Robust ends (median of the first and last 5 %), least-squares slope per hour and doubling time if rising. Change and
 * slope use the shown values `v`; doubling uses the raw readings `raw` (a doubling of "× start" or "0 to 1" values
 * means nothing).
 */
export function spanStats(t, v, a, b, raw = v) {
	const [i0, i1] = S.range(t, a, b);
	const xs = [];
	const ys = [];
	const rs = [];
	for (let i = i0; i < i1; i++) if (Number.isFinite(v[i]) && Number.isFinite(raw[i])) { xs.push(t[i]); ys.push(v[i]); rs.push(raw[i]); }
	if (xs.length < 3) return null;
	const n = xs.length;
	const edge = Math.max(2, Math.floor(n * 0.05));
	const med = (arr) => { const s = arr.slice().sort((p, q) => p - q); return s[s.length >> 1]; };
	const change = med(ys.slice(-edge)) - med(ys.slice(0, edge));
	const fit = (yy) => {
		let sx = 0, sy = 0, sxx = 0, sxy = 0;
		for (let i = 0; i < n; i++) { const x = xs[i] / 3600; sx += x; sy += yy[i]; sxx += x * x; sxy += x * yy[i]; }
		const den = n * sxx - sx * sx;
		return den ? (n * sxy - sx * sy) / den : NaN;
	};
	const slope = fit(ys);
	let doubling = null;
	if (rs.every((y) => y > 0)) {
		const k = fit(rs.map(Math.log));
		if (k > 0) doubling = Math.LN2 / k;
	}
	return { change, slope, doubling };
}
