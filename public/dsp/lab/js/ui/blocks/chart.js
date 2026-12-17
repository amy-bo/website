// Chart block: header (title, measure, Overlay | Side by side), legend, one plot or a grid of small plots with a shared
// y range, a table view, and the "⋯" items (scale, values, smoothing, show, table, PNG, CSV).

import { registerBlock } from './index.js';
import { createChart, buildLines, resolveMetric, odKeys, yLabel, smoothLabel, isOdMetric, shadeSignals, shadeActive, shadeSlot, planLines, chartMeasures, seriesColour } from '../chart.js';
import { openRunSettings, timeControl } from '../tray.js';
import * as R from '../../core/report.js';
import * as S from '../../core/series.js';
import { statsWindow } from '../../core/stats-window.js';
import { growth, MIN_SPAN_H } from '../../core/stats.js';
import { verdictLine } from '../../core/explain.js';
import { csvRow, safeComment } from '../../core/csv-out.js';
import { h, clear, download, isPhone, icon, menu, popover, closePopover } from '../widgets.js';

const SMOOTH = [0, 60, 300, 1800];
const NORMS = [['raw', 'As measured'], ['fold', '× start'], ['delta', 'Change from start'], ['unit', '0 to 1']];
const TABLE_STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
const VERDICT_MAX = 8;
const idle = (fn) => (window.requestIdleCallback ? window.requestIdleCallback(fn, { timeout: 200 }) : setTimeout(fn, 0));
// Verdicts per run + series + window, shared by every chart block (growth() is not cheap on a 90 h run).
const verdictCache = new Map();

registerBlock('chart', { label: 'Chart', icon: 'chart', create });

function create(ctx, block0) {
	let block = block0;
	let tableOn = block.asTable === true;
	let charts = [];
	let bodyKey = '';

	// Measures. One at a time (default): picking a measure switches every experiment to it. With "Multiple measures"
	// (at the foot of the box) each row has a tick at the left and the right axis: click a side to put the measure on
	// that axis, click its tick again to take it off; clicking the name puts the second on the right, later ones on the
	// axis closest in scale. The box opens for the whole chart (header) or for one experiment (its legend row).
	const metricBtn = h('button', { type: 'button', class: 'sel sel-b', 'aria-haspopup': 'dialog', title: 'Measure: choose one for every experiment, or several with “Multiple measures”' });
	metricBtn.addEventListener('click', () => openMeasures(metricBtn, null));
	const runIdsAll = () => ctx.report().runs.map((r) => r.id);
	const chartKeys = () => chartMeasures(ctx, block).map((m) => m.metric);
	function styleMap() {
		const m = new Map();
		for (const x of chartMeasures(ctx, block)) m.set(x.metric, { axis: x.axis, colour: x.colour, dash: x.dash, width: x.width });
		return m;
	}
	const listFor = (id) => (block.multi && block.runM && block.runM[id] ? block.runM[id].slice() : chartKeys());
	/** Typical size of a measure's readings (median of every visible run), for choosing an axis. */
	function typical(k) {
		const v = [];
		for (const r of ctx.visibleRuns()) {
			const ser = S.seriesOf(r.run, k);
			if (!ser) continue;
			for (let i = 0; i < ser.v.length; i += Math.max(1, Math.floor(ser.v.length / 400))) if (Number.isFinite(ser.v[i])) v.push(Math.abs(ser.v[i]));
		}
		if (!v.length) return null;
		v.sort((p, q) => p - q);
		return v[Math.floor(v.length / 2)] || 1e-9;
	}
	/** The axis a newly added measure goes on: the right for the second, else the side whose readings are closest in scale. */
	function autoSide(k, styles) {
		const on = [...styles.entries()];
		if (!on.some(([, x]) => x.axis === 'r')) return on.length ? 'r' : 'l';
		const t = typical(k);
		const scaleOf = (ax) => {
			const ts = on.filter(([, x]) => x.axis === ax).map(([m]) => typical(m)).filter((x) => x !== null);
			return ts.length ? ts.reduce((p, q) => p + q, 0) / ts.length : null;
		};
		const dist = (x) => (t === null || x === null ? Infinity : Math.abs(Math.log10(t) - Math.log10(x)));
		return dist(scaleOf('l')) <= dist(scaleOf('r')) ? 'l' : 'r';
	}
	/** Save what each experiment shows (Map runId -> measure keys) with each measure's axis and style. */
	function commitSets(sets, styles) {
		const order = chartKeys();
		for (const l of sets.values()) for (const k of l) if (!order.includes(k)) order.push(k);
		const U = order.filter((k) => [...sets.values()].some((l) => l.includes(k)));
		if (!U.length) return false;
		const main = U.find((k) => (styles.get(k) || {}).axis !== 'r') || U[0];
		const st = styles.get(main) || {};
		const extra = U.filter((k) => k !== main).map((k) => {
			const x = styles.get(k) || {};
			return { metric: k, axis: x.axis === 'l' ? 'l' : 'r', colour: x.colour ?? -1, dash: x.dash ?? 1, width: x.width ?? null };
		});
		const same = [...sets.values()].every((l) => U.every((k) => l.includes(k)));
		const runM = {};
		if (!same) for (const [id, l] of sets) runM[id] = U.filter((k) => l.includes(k));
		ctx.patchBlock(block.id, { metric: main, style0: { colour: st.colour ?? -1, dash: st.dash ?? 0, width: st.width ?? null }, extra, runM, multi: U.length > 1 || !!block.multi, y: null, y2: null });
		return true;
	}
	/** One measure for every experiment (multiple measures off). */
	function setOne(k) {
		ctx.patchBlock(block.id, { metric: k, extra: [], runM: {}, multi: false, y: null, y2: null });
	}
	function setMulti(on) {
		if (on) ctx.patchBlock(block.id, { multi: true });
		else {
			const first = chartKeys()[0] || resolveMetric(ctx, block);
			ctx.patchBlock(block.id, { metric: first, extra: [], runM: {}, multi: false, y2: null });
		}
	}
	/** Multiple measures: turn measure k (or every OD angle for 'od*') on or off, on a side or the side that suits it. */
	function toggleMeasure(k, side, runId) {
		const styles = styleMap();
		const ids = runIdsAll();
		const sets = new Map(ids.map((id) => [id, listFor(id)]));
		const scope = runId ? [runId] : ids;
		const keys = k === 'od*' ? metricOptions().map(([x]) => x).filter((x) => x !== 'od*' && x.startsWith('od')) : [k];
		const allOn = keys.every((x) => scope.every((id) => sets.get(id).includes(x)));
		const sameSide = side === null || keys.every((x) => (styles.get(x) || {}).axis === side);
		if (allOn && sameSide) {
			for (const id of scope) sets.set(id, sets.get(id).filter((x) => !keys.includes(x)));
			if (scope.some((id) => !sets.get(id).length)) { ctx.toast('Each experiment keeps at least one measure'); return; }
		} else {
			keys.forEach((x) => {
				const prev = styles.get(x);
				const ax = side || (prev ? prev.axis : k === 'od*' ? 'l' : autoSide(x, styles));
				styles.set(x, prev ? { ...prev, axis: ax } : { axis: ax, colour: -1, dash: styles.size % 4 || 1, width: null }); // each new line its own dash
				for (const id of scope) if (!sets.get(id).includes(x)) sets.get(id).push(x);
			});
		}
		commitSets(sets, styles);
	}
	function openMeasures(anchor, runId) {
		const box = h('div', { class: 'ms-pop', role: 'group', 'aria-label': 'Measures' });
		const paint = () => {
			// Clicking repaints the rows: keep keyboard focus (and Escape) on the same control.
			const fk = box.contains(document.activeElement) ? document.activeElement.dataset.fk : null;
			clear(box);
			setTimeout(() => { const t = fk && box.querySelector(`[data-fk="${CSS.escape(fk)}"]`); if (t) t.focus(); else if (fk) box.querySelector('button, input')?.focus(); }, 0);
			const multi = !!block.multi;
			const styles = styleMap();
			const mine = runId ? listFor(runId) : null;
			const onFor = (k) => (runId ? mine.includes(k) : chartKeys().includes(k));
			if (runId) box.append(h('p', { class: 'ms-scope' }, multi ? `Measures for ${ctx.nameOf(runId)}` : 'Measure (every experiment)'));
			if (multi) box.append(h('div', { class: 'ms-head' }, h('span', null, 'Left'), h('span', null, 'Measure'), h('span', null, 'Right')));
			for (const [k, label] of metricOptions()) {
				if (k === 'od*' && !multi) continue;
				const odKeys2 = metricOptions().map(([x]) => x).filter((x) => x !== 'od*' && x.startsWith('od'));
				const on = k === 'od*' ? odKeys2.every(onFor) : onFor(k);
				if (!multi) {
					box.append(h('div', { class: 'ms-row ms-one' }, h('span'), h('button', { type: 'button', role: 'radio', 'aria-checked': String(on), class: `ms-name ${on ? 'is-on' : ''}`, dataset: { fk: `n|${k}` },
						onclick: () => { setOne(k); closePopover(); } }, on ? icon('check', 14) : null, label), h('span')));
					continue;
				}
				const ax = on ? (k === 'od*' ? 'l' : (styles.get(k) || {}).axis) : null;
				const tick = (side) => h('button', { type: 'button', class: `ms-tick ${ax === side ? 'is-on' : ''}`, 'aria-pressed': String(ax === side), dataset: { fk: `${side}|${k}` },
					'aria-label': `${label} on the ${side === 'l' ? 'left' : 'right'} axis`, title: ax === side ? 'Click to take it off' : `Put it on the ${side === 'l' ? 'left' : 'right'} axis`,
					onclick: () => { toggleMeasure(k, side, runId); setTimeout(paint, 0); } }, ax === side ? icon('check', 16) : '');
				const name = h('button', { type: 'button', class: `ms-name ${on ? 'is-on' : ''}`, dataset: { fk: `n|${k}` }, title: on ? 'Click to take it off' : 'Add it (it goes on the axis that suits it; or click a side)',
					onclick: () => { toggleMeasure(k, null, runId); setTimeout(paint, 0); } }, label);
				box.append(h('div', { class: 'ms-row' }, tick('l'), name, k === 'od*' ? h('span') : tick('r')));
			}
			const sw = h('input', { type: 'checkbox', checked: multi, id: `ms-multi-${block.id}`, dataset: { fk: 'multi' } });
			sw.addEventListener('change', () => { setMulti(sw.checked); setTimeout(paint, 0); });
			box.append(h('label', { class: 'ms-multi', for: sw.id }, sw, h('span', null, 'Multiple measures'),
				h('span', { class: 'muted' }, multi ? (runId ? 'this experiment' : 'every experiment') : 'off: one for all')));
		};
		paint();
		popover(anchor, box, { label: 'Measures', cls: 'pop-run', trap: true });
	}
	const time = timeControl(ctx, () => resolveMetric(ctx, block));
	const layoutSel = h('select', { class: 'sel', 'aria-label': 'Layout', title: 'Layout: everything on one chart, or one small chart per experiment or per measure' });
	layoutSel.addEventListener('change', () => {
		const v = layoutSel.value;
		ctx.patchBlock(block.id, v === 'overlay' ? { layout: 'overlay' } : { layout: 'grid', split: v === 'grid-m' ? 'measure' : 'run' });
	});
	function paintLayout() {
		const many = chartKeys().length > 1;
		clear(layoutSel).append(h('option', { value: 'overlay' }, 'Overlay'),
			h('option', { value: 'grid' }, many ? 'Side by side: each experiment' : 'Side by side'),
			many ? h('option', { value: 'grid-m' }, 'Side by side: each measure') : null);
		layoutSel.value = block.layout !== 'grid' ? 'overlay' : many && block.split === 'measure' ? 'grid-m' : 'grid';
	}
	const shadeBtn = h('button', { type: 'button', class: 'ib', 'aria-haspopup': 'dialog', title: 'Shading: colour the background wherever something was on (electrolysis, sparging, OD pauses…)', 'aria-label': 'Shading' }, icon('shade'));
	shadeBtn.addEventListener('click', openShading);
	const head = ctx.ui.header(block, { title: block.title, placeholder: 'Chart', controls: [metricBtn, time.el, layoutSel, shadeBtn] });
	const legend = h('ul', { class: 'legend', 'aria-label': 'Experiments on this chart' });
	const verdict = h('ul', { class: 'verdict', hidden: true });
	const body = h('div', { class: 'cb-body' });
	const xcap = h('div', { class: 'chart-xcap', 'aria-hidden': 'true' });
	const el = h('div', { class: 'cb' }, head, legend, body, xcap);
	const vtext = new Map(); // runId -> { text, fit, j }

	// ----- an extra measure's line style -----
	function openMeasureStyle(anchor, k) {
		const box = h('div', { class: 'ax-pop' });
		// Applies to this measure in every experiment (as its line on the chart and in the legend).
		const patch = (p) => {
			const styles = styleMap();
			if (!styles.has(k)) return;
			styles.set(k, { ...styles.get(k), ...p });
			commitSets(new Map(runIdsAll().map((id) => [id, listFor(id)])), styles);
		};
		const paint = () => {
			const e = styleMap().get(k);
			clear(box);
			if (!e) return;
			const cols = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Colour' });
			cols.append(h('button', { type: 'button', role: 'radio', class: 'swatch swatch-own', 'aria-checked': String(e.colour === -1), title: 'Each experiment’s own colour', 'aria-label': 'Each experiment’s own colour', onclick: () => { patch({ colour: -1 }); setTimeout(paint, 0); } }));
			for (let i = 0; i <= 8; i++) {
				cols.append(h('button', { type: 'button', role: 'radio', class: 'swatch', 'aria-checked': String(e.colour === i), title: i === 8 ? 'Black' : `Colour ${i + 1}`, 'aria-label': i === 8 ? 'Black' : `Colour ${i + 1}`,
					style: { background: i === 8 ? 'var(--ink)' : `var(--s${i + 1})` }, onclick: () => { patch({ colour: i }); setTimeout(paint, 0); } }));
			}
			const seg = (label, opts, val, key) => h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label }, ...opts.map(([v, t]) =>
				h('button', { type: 'button', role: 'radio', class: 'seg-b', 'aria-checked': String(val === v), onclick: () => { patch({ [key]: v }); setTimeout(paint, 0); } }, t)));
			box.append(h('b', null, S.metricLabel(k).label),
				h('div', { class: 'field ax-f' }, h('span', null, 'Colour'), cols),
				h('div', { class: 'field ax-f' }, h('span', null, 'Line'), seg('Line type', [[0, 'Solid'], [1, 'Dashed'], [2, 'Dotted'], [3, 'Dash-dot']], e.dash, 'dash')),
				h('div', { class: 'field ax-f' }, h('span', null, 'Weight'), seg('Line weight', [[null, 'Auto'], [1, 'Thin'], [1.5, 'Normal'], [2, 'Thick'], [3, 'Heavy']], e.width, 'width')),
				h('div', { class: 'field ax-f' }, h('span', null, 'Axis'), seg('Axis', [['l', 'Left'], ['r', 'Right']], e.axis, 'axis')),
				h('div', { class: 'rs-actions' }, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => { closePopover(); toggleMeasure(k, null, null); } }, 'Remove from chart')));
		};
		paint();
		popover(anchor, box, { label: `${S.metricLabel(k).label} line`, cls: 'pop-run', trap: true });
	}

	// ----- Match at OD: why a run is not lined up, in plain words, with a way out -----
	function explainMatch(anchor, r) {
		const w = r.why || {};
		const name = ctx.nameOf(r.ref.id);
		const m = w.metric ? S.metricLabel(w.metric).label : 'OD';
		const lines = [];
		if (w.level === null || w.level === undefined) lines.push(`No OD level is reached by every run, so ${name} cannot be lined up automatically. Type a level in the “at OD” box.`);
		else {
			lines.push(`Match at OD lines runs up at the moment each one’s ${m} first reaches ${ctx.fmt.num(w.level)} and stays at or above it for 5 minutes.`);
			lines.push(`It uses a 5-minute average, so short spikes above the level do not count.${Number.isFinite(w.top) ? ` ${name}’s highest 5-minute average is ${ctx.fmt.num(w.top)}.` : ''}`);
		}
		const acts = h('div', { class: 'rs-actions' });
		if (Number.isFinite(w.top) && w.top > 0) {
			const lvl = Number((w.top * 0.95).toPrecision(2)); // just under its highest, so it does stay there
			acts.append(h('button', { type: 'button', class: 'btn btn-sm btn-primary', onclick: () => { closePopover(); ctx.commit({ ...ctx.report(), matchLevel: lvl, x: null }); } }, `Match at ${ctx.fmt.num(lvl)}`));
		}
		acts.append(h('button', { type: 'button', class: 'btn btn-sm', onclick: () => { closePopover(); ctx.commit(R.setAlign(ctx.report(), 'start').report); } }, 'Use time since start'));
		popover(anchor, h('div', { class: 'ax-pop' }, h('b', null, `${name} is not lined up`), ...lines.map((t) => h('p', { class: 'ax-note' }, t)), acts), { label: 'Match at OD', cls: 'pop-run', trap: true });
	}

	// ----- shading -----
	function openShading() {
		const rows = h('div', { class: 'shade-pop' });
		const paintRows = () => {
			const sigs = shadeSignals(ctx.visibleRuns());
			const on = shadeActive(block, sigs);
			clear(rows);
			rows.append(h('p', { class: 'shade-lead' }, sigs.length ? 'Shade the background wherever one of these was on:' : 'Nothing in these experiments was both on and off, so there is nothing to shade.'));
			for (const sig of sigs) {
				const box = h('input', { type: 'checkbox', checked: on.has(sig.key), id: `sh-${block.id}-${sig.key}` });
				box.addEventListener('change', () => {
					const next = new Set(shadeActive(block, sigs));
					if (box.checked) next.add(sig.key); else next.delete(sig.key);
					ctx.patchBlock(block.id, { shadeOn: [...next], show: { ...block.show, periods: true } });
					setTimeout(paintRows, 0);
				});
				const slot = shadeSlot(block, sigs, sig.key);
				const sw = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': `Colour for ${sig.label}` });
				for (let i = 0; i < 6; i++) {
					sw.append(h('button', { type: 'button', role: 'radio', class: 'swatch', 'aria-checked': String(i === slot), title: `Colour ${i + 1}`, 'aria-label': `Colour ${i + 1}`,
						style: { background: `var(--sh${i + 1})` },
						onclick: () => {
							const next = new Set(shadeActive(block, sigs));
							next.add(sig.key);
							ctx.patchBlock(block.id, { shadeColours: { ...block.shadeColours, [sig.key]: i }, shadeOn: [...next], show: { ...block.show, periods: true } });
							setTimeout(paintRows, 0);
						} }));
				}
				rows.append(h('div', { class: 'shade-row' }, h('label', { for: box.id }, box, h('span', null, sig.label)), sw));
			}
			if (sigs.length) {
				const all = h('input', { type: 'checkbox', checked: !!block.show.periods, id: `sh-${block.id}-all` });
				all.addEventListener('change', () => { ctx.patchBlock(block.id, { show: { ...block.show, periods: all.checked } }); setTimeout(paintRows, 0); });
				rows.append(h('div', { class: 'shade-row shade-all' }, h('label', { for: all.id }, all, h('span', null, 'Shading on'))));
			}
		};
		paintRows();
		popover(shadeBtn, rows, { label: 'Shading', cls: 'pop-run', trap: true });
	}

	// ----- header -----
	function metricOptions() {
		const keys = new Set();
		for (const ref of ctx.report().runs) {
			const run = ctx.run(ref.id);
			if (run) for (const k of S.seriesKeys(run)) keys.add(k);
		}
		const list = [...keys];
		const out = list.filter((k) => k.startsWith('od')).map((k) => [k, S.metricLabel(k).label]);
		if (out.length > 1) out.push(['od*', 'OD, all angles']);
		for (const k of list) if (!k.startsWith('od')) out.push([k, S.metricLabel(k).label]);
		if (!out.some(([k]) => k === block.metric) && list.length === 0) out.unshift([block.metric, block.metric === 'od*' ? 'OD, all angles' : S.metricLabel(block.metric).label]);
		return out;
	}

	function renderHeader() {
		const metric = resolveMetric(ctx, block);
		const opts = metricOptions();
		const name = (k) => (opts.find(([x]) => x === k) || [k, k === 'od*' ? 'OD, all angles' : S.metricLabel(k).label])[1];
		const keys = chartKeys();
		const txt = keys.length > 1 ? `${name(keys[0])} + ${keys.length === 2 ? name(keys[1]) : `${keys.length - 1} more`}` : name(keys[0] || metric);
		clear(metricBtn).append(h('span', null, txt), icon('down', 14));
		metricBtn.setAttribute('aria-label', `Measures: ${keys.map(name).join(', ')}`);
		paintLayout();
		time.update();
		shadeBtn.hidden = !shadeSignals(ctx.visibleRuns()).length;
		shadeBtn.classList.toggle('is-off', !block.show.periods);
		head.setTitle(block.title, defaultTitle());
		xcap.textContent = ctx.fmt.axisTitle(xUnit);
	}

	/** The chart's title when none is typed: one experiment with several measures -> the experiment; one measure -> the
	 * measure; several of both -> the measures. */
	function defaultTitle() {
		const plan = planLines(ctx, block);
		const keys = chartKeys();
		if (plan.nRuns === 1 && plan.nKeys > 1) return ctx.nameOf(plan.lines[0].runId);
		if (resolveMetric(ctx, block) === 'od*') return 'OD, all angles';
		if (keys.length > 1) return keys.map((k) => S.metricLabel(k).label).join(', ');
		const m = keys[0] || resolveMetric(ctx, block);
		return m === 'od*' ? 'OD, all angles' : S.metricLabel(m).label;
	}

	// The x-axis title follows the tick labels: 'Hours since …', or 'Time since …' when zoomed in.
	let xUnit = 'h';
	function onXUnit(unit) {
		if (unit === xUnit) return;
		xUnit = unit;
		xcap.textContent = ctx.fmt.axisTitle(xUnit);
	}

	/** A line sample as drawn: the line's colour, dash and weight (or the experiment's colour when it has none). */
	function swatch(line, runId) {
		const svg = h('svg:svg', { class: 'lg-swatch', width: 28, height: 10, viewBox: '0 0 28 10', 'aria-hidden': 'true' });
		const plan = line ? planLines(ctx, block).lines : [];
		const colour = line ? seriesColour(ctx, line, plan) : ctx.colourOf(runId);
		const dash = line ? ['', '7 4', '1.5 3.5', '10 3 2 3'][line.angleIdx % 4] : '';
		const width = line ? (line.measure && line.measure.width) || 2 : 2.5;
		svg.append(h('svg:line', { x1: 1, y1: 5, x2: 27, y2: 5, stroke: colour, 'stroke-width': width + 0.5, 'stroke-dasharray': dash, 'stroke-linecap': 'butt' }));
		return svg;
	}

	// ----- legend: every experiment with its colour, what it did, its settings, and + Add experiment -----
	function renderLegend() {
		const hadFocus = legend.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
		clear(legend);
		const plan = planLines(ctx, block);
		const manyRuns = ctx.report().runs.length > 1;
		const vis = new Map(ctx.visibleRuns().map((r) => [r.ref.id, r]));
		for (const ref of ctx.report().runs) {
			const name = ctx.nameOf(ref.id);
			const r = vis.get(ref.id);
			// The toggle shows the experiment's line exactly as drawn (colour, dash, weight): never a dot for a line. With
			// several measures its lines are listed under it, and the toggle is a plain colour chip (it is not a line).
			const mine = plan.lines.filter((l) => l.runId === ref.id);
			const dot = h('button', {
				type: 'button', class: `chip-line ${ref.hidden ? 'is-hollow' : ''}`, 'aria-pressed': String(!ref.hidden), dataset: { focusKey: `d|${ref.id}` },
				'aria-label': ref.hidden ? `Show ${name}` : `Hide ${name}`, title: ref.hidden ? `Show ${name}` : `Hide ${name}`,
				onclick: () => ctx.commit(R.patchRun(ctx.report(), ref.id, { hidden: !ref.hidden })),
			}, mine.length > 1 ? h('span', { class: 'lg-chip', style: { background: ctx.colourVar(ref.id) }, 'aria-hidden': 'true' }) : swatch(mine[0] || null, ref.id));
			const nameB = h('button', { type: 'button', class: 'lg-name', 'aria-haspopup': 'dialog', dataset: { focusKey: `n|${ref.id}` }, title: `${name}: rename, group, colour, time shift, hide or remove` }, name);
			nameB.addEventListener('click', () => openRunSettings(ctx, nameB, ref.id, {
				back: () => legend.querySelector(`[data-focus-key="n|${CSS.escape(ref.id)}"]`),
				afterRemove: () => legend.querySelector('.lg-name') || legend.querySelector('.lg-add'),
			}));
			const v = vtext.get(ref.id);
			let what = null;
			if (v && !ref.hidden) {
				const short = ctx.shortName(ref.id);
				const t = v.text.startsWith(`${short}: `) ? v.text.slice(short.length + 2) : v.text;
				if (v.fit) {
					const on = fitOn === ref.id;
					what = h('button', { type: 'button', class: 'vd-b', 'aria-pressed': String(on), dataset: { focusKey: `v|${ref.id}` }, title: on ? 'Hide the fitted window' : 'Show where this was measured', onclick: () => toggleFit(v.j, v) }, t);
				} else what = h('span', { class: 'lg-what' }, t);
			}
			const tags = [];
			if (r && r.dimmed && r.reason) {
				const why = h('button', { type: 'button', class: 'tag tag-warn tag-b', 'aria-haspopup': 'dialog', title: 'Why, and what to do' }, r.reason);
				why.addEventListener('click', () => explainMatch(why, r));
				tags.push(why);
			}
			const st = ctx.runState(ref.id);
			if (st === 'loading') tags.push(h('span', { class: 'tag tag-quiet' }, 'Loading'));
			if (st === 'failed') tags.push(h('span', { class: 'tag tag-bad' }, 'Could not load'));
			// Its own measure box (several experiments): the same box as the header's, for this experiment.
			const pick = manyRuns ? h('button', { type: 'button', class: 'ib ib-sm lg-pick', 'aria-haspopup': 'dialog', dataset: { focusKey: `m|${ref.id}` },
				title: `Measures for ${name}`, 'aria-label': `Measures for ${name}` }, icon('down', 14)) : null;
			if (pick) pick.addEventListener('click', () => openMeasures(pick, ref.id));
			const li = h('li', { class: `lg ${ref.hidden ? 'is-hidden' : ''} ${r && r.dimmed ? 'lg-dim' : ''} ${fitOn === ref.id ? 'vd-on' : ''}`, dataset: { run: ref.id } }, dot, nameB, pick, ...tags, what);
			li.addEventListener('pointerenter', () => { if (!ref.hidden) ctx.setHoverRun(ref.id); });
			li.addEventListener('pointerleave', () => ctx.setHoverRun(null));
			legend.append(li);
			// Several measures for this experiment: a line per measure under it, named as on the chart.
			// All on one row (a legend that reads across, as the lines do), wrapping only when it must.
			if (mine.length > 1) {
				const sub = h('li', { class: 'lg lg-sub', dataset: { run: ref.id } });
				for (const l of mine) {
					const b = h('button', { type: 'button', class: 'lg-name lg-measure', 'aria-haspopup': 'dialog', title: `${S.metricLabel(l.key).label}: line colour, type, weight and axis` },
						swatch(l, ref.id), l.name, l.y2 ? h('span', { class: 'lg-axis' }, 'right axis') : null);
					b.addEventListener('click', () => openMeasureStyle(b, l.key));
					sub.append(b);
				}
				sub.addEventListener('pointerenter', () => ctx.setHoverRun(ref.id));
				sub.addEventListener('pointerleave', () => ctx.setHoverRun(null));
				legend.append(sub);
			}
		}
		if (block.show.group && block.layout !== 'grid') {
			const groups = new Map();
			for (const r of ctx.visibleRuns()) if (r.ref.group && !r.dimmed) groups.set(r.ref.group, [...(groups.get(r.ref.group) || []), r.ref.id]);
			for (const [g, ids] of groups) {
				if (ids.length < 2) continue;
				legend.append(h('li', { class: 'lg lg-group' }, h('span', { class: 'stroke', style: { borderColor: 'var(--ink)', borderTopWidth: '3px' } }),
					h('span', { class: 'lg-what' }, `${g}, middle of ${ids.length} runs (shaded: lowest to highest)`)));
			}
		}
		// Shading key: which tint is which setting.
		if (block.show.periods) {
			const all = shadeSignals(ctx.visibleRuns());
			const act = shadeActive(block, all);
			const values = all.filter((x) => act.has(x.key));
			if (values.length) {
				const keyLi = h('li', { class: 'lg lg-shade' });
				for (const x of values) keyLi.append(h('button', { type: 'button', class: 'shade-key', title: 'Shading: change or turn off', onclick: openShading },
					h('span', { class: 'shade-sw', style: { background: `var(--sh${shadeSlot(block, all, x.key) + 1})` } }), x.label));
				legend.append(keyLi);
			}
		}
		// + (Add experiment): an icon at the right end of the legend's first line, not a line of its own.
		const full = ctx.report().runs.length >= 8;
		const add = h('button', { type: 'button', class: 'ib ib-sm lg-add', dataset: { focusKey: 'add' }, disabled: full,
			title: full ? 'A report holds at most eight experiments' : 'Add experiment', 'aria-label': 'Add experiment', onclick: () => ctx.addExperiment() }, icon('plus', 18));
		const firstLi = legend.querySelector('li');
		if (firstLi) firstLi.append(add);
		else legend.append(h('li', { class: 'lg' }, add));
		if (hadFocus) {
			const f = legend.querySelector(`[data-focus-key="${CSS.escape(hadFocus)}"]`);
			if (f) f.focus();
		}
	}

	// ----- plots -----
	let yTimer = 0;
	function onYExtent() {
		if (block.layout !== 'grid' || charts.length < 2 || (block.split === 'measure' && chartKeys().length > 1)) return; // different measures keep their own scales
		clearTimeout(yTimer);
		yTimer = setTimeout(() => {
			let lo = Infinity;
			let hi = -Infinity;
			for (const c of charts) {
				const e = c.chart.yExtent();
				if (!e) continue;
				lo = Math.min(lo, e[0]);
				hi = Math.max(hi, e[1]);
			}
			const r = Number.isFinite(lo) ? [lo, hi] : null;
			for (const c of charts) c.chart.setSharedY(r);
		}, 0);
	}

	function renderBody() {
		const runs = ctx.visibleRuns();
		const byM = block.layout === 'grid' && block.split === 'measure' && chartKeys().length > 1;
		const key = JSON.stringify([tableOn, block.layout, byM, block.layout === 'grid' ? (byM ? chartKeys() : runs.map((r) => r.ref.id)) : 0]);
		if (key === bodyKey) {
			if (tableOn) renderTable();
			else for (const c of charts) c.chart.update(block);
			return;
		}
		bodyKey = key;
		const hadFocus = body.contains(document.activeElement);
		for (const c of charts) c.chart.destroy();
		charts = [];
		clear(body);
		body.className = `cb-body ${block.layout === 'grid' && !tableOn ? 'cb-grid' : ''}`;
		if (tableOn) {
			renderTable();
			return;
		}
		const chartOpts = { ctx, block, onToggleTable: toggleTable, onYExtent, onXUnit, titleOf: () => block.title || defaultTitle() };
		if (byM) {
			// One small chart per measure, every experiment in each.
			for (const m of chartKeys()) {
				const cell = h('div', { class: 'cb-cell' }, h('div', { class: 'cb-cell-head' }, h('span', null, S.metricLabel(m).label)));
				body.append(cell);
				charts.push({ chart: createChart(cell, { ...chartOpts, metric: m, height: isPhone() ? 200 : 220 }), runIds: null });
			}
		} else if (block.layout === 'grid' && runs.length > 0) {
			for (const r of runs) {
				const cell = h('div', { class: 'cb-cell' },
					h('div', { class: 'cb-cell-head' }, h('span', { class: 'dot', style: { background: ctx.colourVar(r.ref.id) } }), h('span', null, ctx.nameOf(r.ref.id))));
				body.append(cell);
				charts.push({ chart: createChart(cell, { ...chartOpts, runIds: [r.ref.id], height: isPhone() ? 200 : 220 }), runIds: [r.ref.id] });
			}
		} else {
			charts.push({ chart: createChart(body, chartOpts), runIds: null });
		}
		if (hadFocus && charts[0]) charts[0].chart.focus();
	}

	function toggleTable() {
		tableOn = !tableOn;
		renderBody();
		const f = body.querySelector(tableOn ? '.tbl-wrap' : '.chart');
		if (f) f.focus();
	}

	// ----- table view -----
	function tableData() {
		const { lines, metric } = buildLines(ctx, block);
		const [a, b] = ctx.view();
		const step = TABLE_STEPS.find((s) => s >= (b - a) / 200) || 86400;
		const rows = [];
		const start = Math.ceil(a / step) * step;
		for (let x = start; x <= b && rows.length < 400; x += step) {
			const vals = lines.map((l) => {
				const tr = l.tr;
				const arr = tr.sm || tr.v;
				const [i0, i1] = S.range(tr.t, x - step / 2 - l.offsetS, x + step / 2 - l.offsetS);
				const xs = [];
				for (let i = i0; i < i1; i++) if (Number.isFinite(arr[i])) xs.push(arr[i]);
				if (!xs.length) return NaN;
				xs.sort((p, q) => p - q);
				return xs[xs.length >> 1];
			});
			rows.push([x, vals]);
		}
		return { lines, metric, rows, step };
	}

	function colName(l, metric) {
		return metric === 'od*' ? `${l.name} · ${S.metricLabel(l.key).label}` : l.name;
	}

	function renderTable() {
		clear(body);
		const { lines, metric, rows, step } = tableData();
		const cap = `${yLabel(block, metric)}, median per ${ctx.fmt.dur(step)}, ${ctx.fmt.x(ctx.view()[0])} to ${ctx.fmt.x(ctx.view()[1])}`;
		const table = h('table', { class: 'tbl' },
			h('caption', null, cap),
			h('thead', null, h('tr', null, h('th', { scope: 'col' }, ctx.fmt.axisTitle()), lines.map((l) => h('th', { scope: 'col' },
				h('span', { class: 'dot', style: { background: ctx.colourVar(l.runId) } }), colName(l, metric))))),
			h('tbody', null, rows.map(([x, vals]) => h('tr', null, h('th', { scope: 'row' }, ctx.fmt.x(x)), vals.map((v) => h('td', null, ctx.fmt.num(v)))))));
		const wrap = h('div', { class: 'tbl-wrap', tabindex: '0', role: 'region', 'aria-label': 'Chart values as a table' }, table);
		wrap.addEventListener('keydown', (e) => {
			if ((e.key === 't' || e.key === 'T') && e.target === wrap) { e.preventDefault(); toggleTable(); }
		});
		const bar = h('div', { class: 'tbl-bar' },
			h('button', { type: 'button', class: 'btn btn-sm', onclick: toggleTable }, 'Back to chart'),
			h('button', { type: 'button', class: 'btn btn-sm', onclick: downloadCsv }, 'Download CSV'));
		body.append(bar, wrap);
	}

	// ----- downloads -----
	function fileBase() {
		const t = block.title || yLabel(block, resolveMetric(ctx, block)).replace(/\s*\(.*$/, '');
		return (t.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'chart').slice(0, 60);
	}

	function downloadCsv() {
		const { lines, metric } = buildLines(ctx, block);
		const [a, b] = ctx.view();
		const clock = ctx.report().align === 'clock';
		const out = [csvRow(['run', 'series', clock ? 'clock_utc' : 'x_hours', 'seconds_since_run_start', 'value', 'raw'])];
		for (const l of lines) {
			const [i0, i1] = S.range(l.tr.t, a - l.offsetS, b - l.offsetS);
			const arr = l.tr.sm || l.tr.v;
			for (let i = i0; i < i1; i++) {
				const x = l.tr.t[i] + l.offsetS;
				const xs = clock ? new Date(x * 1000).toISOString() : (x / 3600).toFixed(5);
				const v = arr[i];
				const raw = l.series.v[i];
				out.push(csvRow([l.name, l.key, xs, l.tr.t[i].toFixed(3), v, raw], [0]));
			}
		}
		const note = safeComment(`${yLabel(block, metric)}; ${ctx.fmt.axisTitle()}`);
		download(new Blob([note + '\n' + out.join('\n') + '\n'], { type: 'text/csv' }), `${fileBase()}.csv`);
	}

	async function downloadPng() {
		const c = charts[0];
		if (!c) return;
		const legendItems = ctx.visibleRuns().map((r) => ({ name: ctx.nameOf(r.ref.id), colour: ctx.colourOf(r.ref.id) }));
		const title = block.title || yLabel(block, resolveMetric(ctx, block)).replace(/\s*\(.*$/, '');
		const blob = await c.chart.toPng(title, legendItems);
		if (blob) download(blob, `${fileBase()}.png`);
	}

	// ----- menu -----
	function menuItems() {
		const patch = (p) => ctx.patchBlock(block.id, p);
		const show = (k) => ({ label: { verdict: 'What each experiment did', events: 'Log entries (lines)', media: 'Photos and video', periods: 'Shading', fit: 'Growth fit', group: 'Group average' }[k], checked: !!block.show[k], onSelect: () => patch({ show: { ...block.show, [k]: !block.show[k] } }) });
		const od = isOdMetric(resolveMetric(ctx, block));
		const scale = [['linear', 'Linear'], ['log', 'Log']].map(([v, l]) => ({ label: l, radio: true, checked: block.scale === v, onSelect: () => patch({ scale: v, y: null }) }));
		// Linear OD axes start at zero; "Fit to data" trades that for a tight range.
		if (od && block.scale === 'linear') scale.push({ label: 'Fit to data', checked: !!block.tight, onSelect: () => patch({ tight: !block.tight, y: null }) });
		const c0 = !tableOn && charts[0] ? charts[0].chart : null;
		const zoomed = ctx.isZoomed() || !!block.y;
		return [
			{ group: 'Zoom', items: [
				{ label: 'Zoom in', icon: 'plus', disabled: !c0, onSelect: () => c0 && c0.zoomIn() },
				{ label: 'Zoom out', icon: 'minus', disabled: !c0 || !ctx.isZoomed(), onSelect: () => c0 && c0.zoomOut() },
				{ label: 'Reset zoom', icon: 'reset', disabled: !c0 || !zoomed, onSelect: () => c0 && c0.resetZoom() },
				{ label: 'Measure a span', icon: 'chart', disabled: !c0, onSelect: () => { if (c0) { c0.focus(); c0.measureMode(); } } },
			] },
			{ group: 'Scale', items: scale },
			{ group: 'Values', items: NORMS.map(([v, l]) => ({ label: l, radio: true, checked: block.norm === v, onSelect: () => patch({ norm: v, y: null }) })) },
			{ group: 'Smoothing', items: SMOOTH.map((s) => ({ label: s ? smoothLabel(s) : 'Off', radio: true, checked: block.smoothS === s, onSelect: () => patch({ smoothS: s }) })) },
			{ group: 'Show', items: (od ? ['verdict'] : []).concat(['events', 'media', 'periods', 'fit', 'group']).map(show).concat([
				{ label: 'Time map (the overview with the zoom window)', checked: ctx.report().map !== false, onSelect: () => ctx.commit({ ...ctx.report(), map: ctx.report().map === false }) },
			]) },
			'sep',
			{ label: tableOn ? 'View as chart' : 'View as table', icon: 'table', onSelect: toggleTable },
			{ label: 'Download PNG', icon: 'download', disabled: tableOn, onSelect: downloadPng },
			{ label: 'Download CSV', icon: 'download', onSelect: downloadCsv },
		];
	}

	// ----- verdict strip: one plain line per run, from the same numbers as the Numbers block -----
	let verdictJob = 0;
	let fitOn = null; // runId whose fitted window is highlighted from the strip
	function verdictPlan() {
		const metric = resolveMetric(ctx, block);
		if (!block.show.verdict || !isOdMetric(metric)) return null;
		const zoomed = ctx.isZoomed();
		const view = ctx.view();
		if (zoomed && view[1] - view[0] < MIN_SPAN_H * 3600) return null; // too short to say anything (as Numbers)
		return ctx.visibleRuns().filter((r) => !r.dimmed).map((r) => {
			const key = metric === 'od*' ? (S.seriesOf(r.run, 'od90') ? 'od90' : odKeys([r])[0]) : metric;
			const series = key ? S.seriesOf(r.run, key) : null;
			if (!series || !series.t.length) return null;
			const win = statsWindow(r.run, series, { window: 'view', view: zoomed ? view : null, offsetS: r.offsetS });
			const a = Math.max(win.aS, series.t[0]);
			const b = Math.min(win.bS, series.t[series.t.length - 1]);
			const ck = `${r.ref.id}|${key}|${Math.round(a)}|${Math.round(b)}`;
			return { r, key, series, win, hours: (b - a) / 3600, ck };
		}).filter(Boolean);
	}

	function renderVerdict() {
		const jobs = verdictPlan();
		const job = ++verdictJob;
		if (!jobs || !jobs.length) {
			if (vtext.size) {
				vtext.clear();
				renderLegend();
			}
			return;
		}
		const paint = () => {
			if (job !== verdictJob) return;
			vtext.clear();
			for (const j of jobs.slice(0, VERDICT_MAX)) {
				const v = verdictCache.get(j.ck);
				vtext.set(j.r.ref.id, v ? { ...v, j } : { text: 'working out…', j });
			}
			renderLegend();
		};
		paint();
		// Work out the missing ones off the main paint, one run per idle slice.
		const todo = jobs.filter((j) => !verdictCache.has(j.ck));
		const next = () => {
			if (job !== verdictJob || !todo.length) return;
			const j = todo.shift();
			let text;
			let fit = null;
			try {
				const gr = S.seriesOf(j.r.run, 'gr');
				const g = growth(j.series.t, j.series.v, { aS: j.win.aS, bS: j.win.bS, maskS: S.artefactMask(j.r.run), gr: gr ? { tS: gr.t, v: gr.v } : undefined });
				text = verdictLine(g, ctx.shortName(j.r.ref.id), { hours: j.hours });
				if (g && g.mu && Number.isFinite(g.mu.value) && Number.isFinite(g.mu.t0S)) fit = { t0S: g.mu.t0S, t1S: g.mu.t1S, mu: g.mu.value };
			} catch (e) {
				console.warn('verdict failed', e);
				text = `${ctx.shortName(j.r.ref.id)}: could not be worked out`;
			}
			verdictCache.set(j.ck, { text, fit, key: j.key });
			if (verdictCache.size > 200) verdictCache.delete(verdictCache.keys().next().value);
			paint();
			if (todo.length) idle(next);
		};
		if (todo.length) idle(next);
	}

	function hoverable(li) {
		li.addEventListener('pointerenter', () => ctx.setHoverRun(li.dataset.run));
		li.addEventListener('pointerleave', () => ctx.setHoverRun(null));
		return li;
	}

	function toggleFit(j, v) {
		const on = fitOn !== j.r.ref.id;
		if (fitOn) for (const c of charts) c.chart.showFit(fitOn, null);
		fitOn = on ? j.r.ref.id : null;
		if (on) for (const c of charts) c.chart.showFit(j.r.ref.id, v.fit, v.key);
		ctx.announce(on ? 'Fitted window shown on the chart' : 'Fitted window hidden');
		renderLegend();
		const b = legend.querySelector('.vd-on .vd-b');
		if (b && on) b.focus();
	}

	function renderAll() {
		renderHeader();
		renderVerdict();
		renderLegend();
		renderBody();
		if (fitOn) {
			const j = (verdictPlan() || []).find((x) => x.r.ref.id === fitOn);
			const v = j && verdictCache.get(j.ck);
			for (const c of charts) c.chart.showFit(fitOn, v && v.fit ? v.fit : null, v && v.key);
			if (!v || !v.fit) fitOn = null;
		}
	}

	ctx.on('runs', renderAll);
	ctx.on('report', ({ report }) => {
		const b = report.blocks.find((x) => x.id === block.id);
		if (!b) return;
		block = b;
		renderAll();
	});
	ctx.on('range', ({ live }) => {
		if (live) return;
		if (tableOn) renderTable();
		renderVerdict();
		renderLegend();
	});
	ctx.on('hoverRun', (id) => {
		for (const item of el.querySelectorAll('.legend [data-run]')) item.classList.toggle('lg-faded', !!id && id !== item.dataset.run);
	});
	renderAll();

	return {
		el,
		update(b) {
			block = b;
			renderAll();
		},
		destroy() {
			for (const c of charts) c.chart.destroy();
			charts = [];
		},
		menuItems,
		charts: () => charts.map((c) => c.chart),
	};
}
