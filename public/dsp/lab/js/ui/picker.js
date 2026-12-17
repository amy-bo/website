// Run cards: the empty state ("Pick one or more experiments") and the "Add experiment" dialog share them.

import { exampleGroups } from '../data/examples.js';
import { seriesOf } from '../core/series.js';
import { h, clear, dialog, iconButton, icon } from './widgets.js';
import { importCsv, removeImported } from './save.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const sparkCache = new Map();

function dateOf(ms) {
	if (!Number.isFinite(ms)) return '';
	const d = new Date(ms);
	return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function lengthOf(hrs) {
	if (!(hrs > 0)) return '';
	if (hrs < 1) return `${Math.round(hrs * 60)} min`;
	if (hrs < 48) return `${Math.round(hrs * 10) / 10} h`;
	return `${Math.round(hrs / 24 * 10) / 10} days`;
}

/** Sixty medians of the first OD series of a run (for runs the catalogue has no sparkline for yet). */
function sparkOfRun(run) {
	const keys = Object.keys(run.series).filter((k) => /^od\d/.test(k)).sort((a, b) => Math.abs(parseFloat(a.slice(2)) - 90) - Math.abs(parseFloat(b.slice(2)) - 90));
	const s = keys.length ? seriesOf(run, keys[0]) : null;
	if (!s || !s.v.length) return null;
	const out = [];
	const n = s.v.length;
	for (let k = 0; k < 60; k++) {
		const a = Math.floor((k * n) / 60);
		const b = Math.max(a + 1, Math.floor(((k + 1) * n) / 60));
		const xs = [];
		for (let i = a; i < b && i < n; i++) if (Number.isFinite(s.v[i])) xs.push(s.v[i]);
		xs.sort((p, q) => p - q);
		out.push(xs.length ? xs[xs.length >> 1] : NaN);
	}
	return out.some(Number.isFinite) ? out : null;
}

// Cards without a catalogue sparkline load their run only once scrolled into view, at most two at a time.
const sparkQueue = [];
let sparkBusy = 0;
let sparkObserver = null;
const sparkWaiting = new WeakMap();

function pumpSparks() {
	while (sparkBusy < 2 && sparkQueue.length) {
		const { ctx, id, host } = sparkQueue.shift();
		if (!host.isConnected) continue;
		if (sparkCache.has(id)) {
			clear(host).append(sparkSvg(sparkCache.get(id)));
			continue;
		}
		sparkBusy++;
		ctx.source.load(id).then((run) => {
			const sp = sparkOfRun(run);
			sparkCache.set(id, sp);
			if (host.isConnected) clear(host).append(sparkSvg(sp));
		}, () => {}).finally(() => {
			sparkBusy--;
			pumpSparks();
		});
	}
}

function lazySpark(ctx, id, host) {
	const job = { ctx, id, host };
	if (typeof IntersectionObserver !== 'function') {
		sparkQueue.push(job);
		pumpSparks();
		return;
	}
	if (!sparkObserver) {
		sparkObserver = new IntersectionObserver((entries) => {
			for (const en of entries) {
				if (!en.isIntersecting) continue;
				sparkObserver.unobserve(en.target);
				const j = sparkWaiting.get(en.target);
				sparkWaiting.delete(en.target);
				if (j) sparkQueue.push(j);
			}
			pumpSparks();
		}, { rootMargin: '100px' });
	}
	sparkWaiting.set(host, job);
	sparkObserver.observe(host);
}

function sparkSvg(values) {
	const w = 132;
	const ht = 30;
	const svg = h('svg:svg', { class: 'spark', viewBox: `0 0 ${w} ${ht}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
	if (!values) {
		svg.append(h('svg:line', { x1: 0, y1: ht - 2, x2: w, y2: ht - 2, class: 'spark-none' }));
		return svg;
	}
	const fin = values.filter(Number.isFinite);
	const lo = Math.min(...fin);
	const hi = Math.max(...fin);
	const pts = [];
	values.forEach((v, i) => {
		if (!Number.isFinite(v)) return;
		const x = (i / (values.length - 1)) * (w - 2) + 1;
		const y = hi > lo ? ht - 3 - ((v - lo) / (hi - lo)) * (ht - 6) : ht / 2;
		pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
	});
	svg.append(h('svg:polyline', { points: pts.join(' '), fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }));
	return svg;
}

/** A selectable card for a catalogue entry. */
function card(ctx, e, selected, onToggle, { added = false } = {}) {
	const sparkHost = h('span', { class: 'card-spark' });
	const spark = e.spark || sparkCache.get(e.id) || null;
	sparkHost.append(sparkSvg(spark));
	if (!spark && e.origin === 'amybo') lazySpark(ctx, e.id, sparkHost);
	const meta = [e.unit && e.origin !== 'example' ? e.unit.toUpperCase() : '', dateOf(e.t0Ms), lengthOf(e.hours)].filter(Boolean).join(' · ');
	const tagText = added ? 'Added' : e.simulated ? 'Simulated' : e.origin === 'import' ? 'Imported' : '';
	const b = h('button', { type: 'button', class: `card ${added ? 'is-added' : ''}`, 'aria-pressed': String(selected), title: e.blurb ? e.blurb.slice(0, 200) : null, disabled: added },
		h('span', { class: 'card-top' },
			h('span', { class: 'card-name' }, e.label),
			tagText ? h('span', { class: `tag ${added ? 'tag-added' : ''}` }, tagText) : null,
			added ? null : h('span', { class: 'card-tick', 'aria-hidden': 'true' }, icon('check', 14))),
		sparkHost,
		h('span', { class: 'card-meta' }, meta));
	b.addEventListener('click', () => {
		const on = b.getAttribute('aria-pressed') !== 'true';
		b.setAttribute('aria-pressed', String(on));
		onToggle(e.id, on);
	});
	if (e.origin !== 'import' || added) return b;
	// Imported runs live in this browser only: they can be removed from it.
	const wrap = h('div', { class: 'card-wrap' }, b);
	wrap.append(iconButton('trash', `Remove ${e.label} from this browser`, async () => {
		if (b.getAttribute('aria-pressed') === 'true') b.click();
		wrap.remove();
		await removeImported(ctx, e.id);
	}, { cls: 'ib-sm card-del' }));
	return wrap;
}

/** Let CSV files be dropped on an element. */
function dropZone(el, ctx, after) {
	let depth = 0;
	el.addEventListener('dragenter', (e) => {
		if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
		e.preventDefault();
		depth++;
		el.classList.add('is-drop');
	});
	el.addEventListener('dragover', (e) => {
		if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = 'copy';
	});
	el.addEventListener('dragleave', () => {
		depth = Math.max(0, depth - 1);
		if (!depth) el.classList.remove('is-drop');
	});
	el.addEventListener('drop', async (e) => {
		e.preventDefault();
		depth = 0;
		el.classList.remove('is-drop');
		const ids = await importCsv(ctx, [...(e.dataTransfer.files || [])]);
		if (ids.length && after) after();
	});
}

/** Call fn(list) with the experiment list now (when ready) and on every change; onError(retry) when it fails. */
function whenCatalogue(ctx, fn, onError) {
	const offs = [ctx.on('catalogue', (list) => fn(list))];
	if (onError) offs.push(ctx.on('catalogue:error', () => onError()));
	const st = ctx.catalogueState ? ctx.catalogueState() : 'ready';
	if (st === 'ready' || ctx.catalogue().length) fn(ctx.catalogue());
	else if (st === 'error' && onError) onError();
	return () => offs.forEach((f) => f());
}

/** The "could not load" state with a Retry button, in `grid`. */
function catalogueFailed(ctx, grid) {
	clear(grid);
	const retry = h('button', { type: 'button', class: 'btn btn-sm' }, 'Retry');
	retry.addEventListener('click', () => {
		clear(grid).append(h('p', { class: 'muted' }, 'Loading experiments…'));
		ctx.refreshCatalogue().catch(() => {});
	});
	grid.append(h('div', { class: 'cards-error', role: 'status' }, h('p', { class: 'muted' }, 'The experiment list could not be loaded.'), retry));
}

function importInput(ctx, after) {
	const input = h('input', { type: 'file', accept: '.csv,text/csv', multiple: true, hidden: true });
	input.addEventListener('change', async () => {
		const files = [...input.files];
		input.value = '';
		if (!files.length) return;
		const ids = await importCsv(ctx, files);
		if (ids.length && after) after();
	});
	return input;
}

function tryExample(ctx) {
	const ids = Object.keys(exampleGroups);
	ctx.addRuns(ids);
}

/** The empty state: heading, run cards, Open, and two quiet links. */
export function renderEmpty(host, ctx) {
	const chosen = new Set();
	const grid = h('div', { class: 'cards', role: 'group', 'aria-label': 'Experiments' }, h('p', { class: 'muted' }, 'Loading experiments…'));
	const open = h('button', { type: 'button', class: 'btn btn-primary', disabled: true }, 'Open');
	open.addEventListener('click', () => ctx.addRuns([...chosen]));
	const imp = importInput(ctx);
	const panel = h('div', { class: 'empty' },
		h('h2', { class: 'empty-h' }, 'Pick one or more experiments'),
		grid,
		h('div', { class: 'empty-actions' }, open,
			h('button', { type: 'button', class: 'link', onclick: () => tryExample(ctx) }, 'Try the example (simulated data)'),
			h('button', { type: 'button', class: 'link', onclick: () => imp.click() }, 'Import Pioreactor CSV'),
			imp));
	host.append(panel);
	dropZone(panel, ctx);
	const off = whenCatalogue(ctx, (list) => {
		if (!host.contains(panel)) {
			off();
			return;
		}
		clear(grid);
		const real = list.filter((e) => e.origin !== 'example');
		if (!real.length) grid.append(h('p', { class: 'muted' }, 'No experiments found here.'));
		for (const e of real) {
			grid.append(card(ctx, e, false, (id, on) => {
				if (on) chosen.add(id);
				else chosen.delete(id);
				open.disabled = chosen.size === 0;
				open.textContent = chosen.size > 1 ? `Open ${chosen.size}` : 'Open';
			}));
		}
	}, () => catalogueFailed(ctx, grid));
}

/** The "Add experiment" dialog. */
export function openPicker(ctx, { exclude = [] } = {}) {
	const chosen = new Set();
	const room = 8 - ctx.report().runs.length;
	const grid = h('div', { class: 'cards', role: 'group', 'aria-label': 'Experiments' });
	const addBtn = h('button', { type: 'button', class: 'btn btn-primary', disabled: true }, 'Add');
	const search = h('input', { type: 'search', class: 'inp', placeholder: 'Search', 'aria-label': 'Search experiments', hidden: true });
	const imp = importInput(ctx, () => dlg.close());
	const body = h('div', { class: 'picker' }, search, grid,
		h('div', { class: 'empty-actions' }, addBtn,
			h('button', { type: 'button', class: 'link', onclick: () => imp.click() }, 'Import Pioreactor CSV'), imp));
	const dlg = dialog('Add experiment', body, { wide: true });
	dropZone(body, ctx, () => dlg.close());
	addBtn.addEventListener('click', () => {
		dlg.close();
		ctx.addRuns([...chosen]);
	});
	let entries = [];
	const onToggle = (id, on) => {
		if (on) chosen.add(id);
		else chosen.delete(id);
		addBtn.disabled = chosen.size === 0 || chosen.size > room;
		addBtn.textContent = chosen.size > room ? `Room for ${room} more` : chosen.size > 1 ? `Add ${chosen.size}` : 'Add';
	};
	const paint = () => {
		clear(grid);
		const q = search.value.trim().toLowerCase();
		const list = entries.filter((e) => !q || `${e.label} ${e.unit} ${e.blurb}`.toLowerCase().includes(q));
		if (!list.length) grid.append(h('p', { class: 'muted' }, 'Nothing matches.'));
		// Runs already in the report stay listed, tagged "Added"; the simulated examples sit under their own heading.
		const real = list.filter((e) => e.origin !== 'example');
		const ex = list.filter((e) => e.origin === 'example');
		for (const e of real) grid.append(card(ctx, e, chosen.has(e.id), onToggle, { added: exclude.includes(e.id) }));
		if (ex.length) {
			grid.append(h('h3', { class: 'cards-h' }, 'Examples (simulated)'));
			for (const e of ex) grid.append(card(ctx, e, chosen.has(e.id), onToggle, { added: exclude.includes(e.id) }));
		}
	};
	search.addEventListener('input', paint);
	grid.append(h('p', { class: 'muted' }, 'Loading experiments…'));
	const off = whenCatalogue(ctx, (list) => {
		entries = list;
		search.hidden = list.length <= 8;
		paint();
	}, () => catalogueFailed(ctx, grid));
	dlg.el.addEventListener('close', off);
}
