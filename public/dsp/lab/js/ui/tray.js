// Run tray: a chip per run (dot toggles hide, chip opens its settings), "+ Add experiment", and the time alignment
// control with the match level field.

import * as R from '../core/report.js';
import { h, clear, icon, popover, segmented, closePopover, keepFocus } from './widgets.js';

const ALIGNS = [
	{ value: 'start', label: 'Since start' },
	{ value: 'clock', label: 'Clock time' },
	{ value: 'match', label: 'Match at OD' },
];

/** Make the tray in `host`; returns { update() }. */
export function createTray(host, ctx, { onAdd }) {
	const chips = h('div', { class: 'chips', role: 'list', 'aria-label': 'Runs in this report' });
	const add = h('button', { type: 'button', class: 'btn btn-quiet add-run', onclick: onAdd }, icon('plus', 16), h('span', null, 'Add experiment'));
	const align = segmented(ALIGNS, ctx.report().align, (v) => {
		const { report, reset } = R.setAlign(ctx.report(), v);
		ctx.commit(report);
		if (reset) ctx.toast('Fixed time spans were reset because the time axis changed');
	}, { label: 'Time axis' });
	const level = h('input', {
		type: 'number', class: 'level', step: 'any', min: '0', inputmode: 'decimal', 'aria-label': 'Match level (OD)',
		title: 'OD level each run is matched at; empty = automatic', placeholder: 'auto',
	});
	level.addEventListener('focus', () => ctx.emit('matchGuide', { level: guideLevel() }));
	level.addEventListener('input', () => ctx.emit('matchGuide', { level: guideLevel() }));
	level.addEventListener('blur', () => ctx.emit('matchGuide', { level: null }));
	level.addEventListener('change', () => {
		const v = level.value.trim() === '' ? null : Number(level.value);
		const r = ctx.report();
		if (v !== null && !(v > 0)) return;
		if (v !== r.matchLevel) ctx.commit({ ...r, matchLevel: v, x: null });
	});
	const levelWrap = h('label', { class: 'level-wrap' }, h('span', { class: 'level-at' }, 'at'), level);
	const timeLabel = h('span', { class: 'tray-label', id: 'tray-time' }, 'Time');
	align.el.setAttribute('aria-labelledby', 'tray-time');
	align.el.removeAttribute('aria-label');
	const right = h('div', { class: 'tray-time' }, timeLabel, align.el, levelWrap);
	const el = h('section', { class: 'tray', 'aria-label': 'Runs and time axis' }, h('div', { class: 'tray-runs' }, chips, add), right);
	host.append(el);

	function guideLevel() {
		const v = Number(level.value);
		return level.value.trim() !== '' && v > 0 ? v : ctx.matchLevel();
	}

	function tagsFor(ref) {
		const tags = [];
		const run = ctx.run(ref.id);
		const cat = ctx.catalogue().find((e) => e.id === ref.id);
		const origin = run ? run.origin : cat ? cat.origin : ref.id.startsWith('example/') ? 'example' : ref.id.startsWith('import/') ? 'import' : 'amybo';
		if (origin === 'example') tags.push(['Simulated', '']);
		if (origin === 'import') tags.push(['Imported', '']);
		const st = ctx.runState(ref.id);
		if (st === 'loading') tags.push(['Loading', 'tag-quiet']);
		if (st === 'failed') tags.push(['Could not load', 'tag-bad']);
		const vr = ctx.visibleRuns().find((x) => x.ref.id === ref.id);
		if (vr && vr.dimmed && vr.reason) tags.push([vr.reason, 'tag-warn']);
		return tags;
	}

	function chip(ref) {
		const name = ctx.nameOf(ref.id);
		const dot = h('button', {
			type: 'button', class: `chip-dot ${ref.hidden ? 'is-hollow' : ''}`, 'aria-pressed': String(!ref.hidden),
			'aria-label': `Show ${name}`, title: ref.hidden ? `Show ${name}` : `Hide ${name}`,
			style: { '--c': ctx.colourVar(ref.id) },
			onclick: () => ctx.commit(R.patchRun(ctx.report(), ref.id, { hidden: !ref.hidden })),
		}, h('span', { class: 'dot', 'aria-hidden': 'true' }));
		const main = h('button', { type: 'button', class: 'chip-main', 'aria-haspopup': 'dialog', title: `${name}: settings` },
			h('span', { class: 'chip-name' }, name),
			tagsFor(ref).map(([t, cls]) => h('span', { class: `tag ${cls}` }, t)));
		main.addEventListener('click', () => openRunSettings(ctx, main, ref.id, { back: () => chipOf(ref.id) && chipOf(ref.id).querySelector('.chip-main') }));
		const c = h('div', { class: `chip ${ref.hidden ? 'is-hidden' : ''}`, role: 'listitem', dataset: { run: ref.id } }, dot, main);
		c.addEventListener('pointerenter', () => { if (!ref.hidden) ctx.setHoverRun(ref.id); });
		c.addEventListener('pointerleave', () => ctx.setHoverRun(null));
		return c;
	}

	const chipOf = (rid) => [...chips.querySelectorAll('.chip')].find((c) => c.dataset.run === rid);

	function update() {
		const r = ctx.report();
		clear(chips);
		for (const ref of r.runs) chips.append(chip(ref));
		add.disabled = r.runs.length >= 8;
		add.title = add.disabled ? 'A report holds at most eight runs' : 'Add experiment';
		align.set(r.align);
		// The field keeps its place on the Time line (hidden, not removed), so choosing Match at OD moves nothing.
		levelWrap.classList.toggle('is-off', r.align !== 'match');
		if (document.activeElement !== level) {
			level.value = Number.isFinite(r.matchLevel) ? String(r.matchLevel) : '';
			const auto = ctx.matchLevel();
			level.placeholder = !Number.isFinite(r.matchLevel) && auto !== null ? ctx.fmt.num(auto) : 'auto';
		}
	}

	ctx.on('runs', update);
	ctx.on('catalogue', update);
	return { update, el };
}

/**
 * A run's settings (name, group, colour, time shift, hide, remove) in a popover at `anchor`. `back()` gives the element
 * that Escape returns to; `afterRemove` the element focus goes to after Remove.
 */
export function openRunSettings(ctx, anchor, id, { back = () => anchor, afterRemove = () => null } = {}) {
	const ref0 = ctx.report().runs.find((r) => r.id === id);
	if (!ref0) return;
	const run = ctx.run(id);
	const patch = (p) => ctx.commit(R.patchRun(ctx.report(), id, p));
	const cur = () => ctx.report().runs.find((r) => r.id === id) || ref0;

	const name = h('input', { type: 'text', class: 'inp', value: ref0.name || '', placeholder: run ? run.label : id, maxlength: '40', id: 'rs-name' });
	name.addEventListener('change', () => patch({ name: name.value.trim() || null }));
	const groups = [...new Set(ctx.report().runs.map((r) => r.group).filter(Boolean))];
	const dl = h('datalist', { id: 'rs-groups' }, groups.map((g) => h('option', { value: g })));
	const group = h('input', { type: 'text', class: 'inp', value: ref0.group || '', list: 'rs-groups', maxlength: '40', id: 'rs-group', placeholder: 'none' });
	group.addEventListener('change', () => patch({ group: group.value.trim() || null }));

	// Colour: a radio group with one tab stop; arrows move and choose (skipping colours other runs use), Home/End,
	// Space or Enter choose the focused one.
	const used = new Set(ctx.report().runs.filter((r) => r.id !== id).map((r) => r.colour));
	const swatches = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Colour' });
	const sw = [];
	for (let i = 0; i < 8; i++) {
		const b = h('button', {
			type: 'button', role: 'radio', class: 'swatch', dataset: { i: String(i) },
			'aria-label': `Colour ${i + 1}${used.has(i) ? ', used by another run' : ''}`, title: used.has(i) ? 'Used by another run' : `Colour ${i + 1}`,
			disabled: used.has(i), style: { background: `var(--s${i + 1})` },
		});
		b.addEventListener('click', () => choose(i));
		swatches.append(b);
		sw.push(b);
	}
	const paintSwatches = () => {
		const c = cur().colour;
		sw.forEach((b, i) => {
			b.setAttribute('aria-checked', String(c === i));
			b.tabIndex = c === i ? 0 : -1;
		});
		if (!sw.some((b) => b.tabIndex === 0)) (sw.find((b) => !b.disabled) || sw[0]).tabIndex = 0;
	};
	const choose = (i) => {
		if (used.has(i)) return;
		if (cur().colour !== i) patch({ colour: i });
		paintSwatches();
		sw[i].focus();
	};
	swatches.addEventListener('keydown', (e) => {
		const i = sw.indexOf(document.activeElement);
		if (i < 0) return;
		const free = sw.map((b, k) => k).filter((k) => !used.has(k));
		const at = free.indexOf(i);
		let j = null;
		if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = free[(at + 1) % free.length];
		else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = free[(at - 1 + free.length) % free.length];
		else if (e.key === 'Home') j = free[0];
		else if (e.key === 'End') j = free[free.length - 1];
		else if (e.key === ' ' || e.key === 'Enter') j = i;
		if (j === null || j === undefined) return;
		e.preventDefault();
		choose(j);
	});
	paintSwatches();

	const shift = h('input', { type: 'number', class: 'inp inp-num', step: '0.1', value: String(ref0.shiftH || 0), id: 'rs-shift' });
	const setShift = (v) => {
		const n = Math.round(v * 100) / 100;
		shift.value = String(n);
		patch({ shiftH: n });
	};
	shift.addEventListener('change', () => setShift(Number(shift.value) || 0));
	const nudge = (d, lbl) => h('button', { type: 'button', class: 'ib ib-sm', 'aria-label': lbl, title: lbl, onclick: () => setShift((Number(shift.value) || 0) + d) }, icon(d < 0 ? 'minus' : 'plus', 16));

	const hide = h('button', { type: 'button', class: 'btn btn-sm' }, ref0.hidden ? 'Show' : 'Hide');
	hide.addEventListener('click', () => {
		patch({ hidden: !cur().hidden });
		hide.textContent = cur().hidden ? 'Show' : 'Hide';
	});
	const remove = h('button', { type: 'button', class: 'btn btn-sm btn-danger' }, 'Remove');
	remove.addEventListener('click', () => {
		const restore = keepFocus(() => afterRemove(), document.body);
		closePopover(false);
		ctx.commit(R.removeRun(ctx.report(), id));
		restore();
		ctx.toast(`${ctx.nameOf(id)} removed`, { actions: [{ label: 'Undo', onClick: () => ctx.undo() }] });
	});

	const body = h('div', { class: 'run-settings' },
		h('div', { class: 'rs-head' }, h('span', { class: 'dot', style: { background: ctx.colourVar(id) } }), h('b', null, run ? run.label : ctx.nameOf(id))),
		run && run.blurb ? h('p', { class: 'rs-blurb' }, run.blurb.length > 160 ? run.blurb.slice(0, 157) + '…' : run.blurb) : null,
		h('label', { class: 'field', for: 'rs-name' }, h('span', null, 'Name'), name),
		h('label', { class: 'field', for: 'rs-group' }, h('span', null, 'Group'), group, dl),
		h('div', { class: 'field' }, h('span', { id: 'rs-col' }, 'Colour'), swatches),
		h('div', { class: 'field' }, h('label', { for: 'rs-shift' }, 'Time shift (hours)'),
			h('div', { class: 'shift-row' }, nudge(-0.5, 'Half an hour earlier'), shift, nudge(0.5, 'Half an hour later'))),
		h('div', { class: 'rs-actions' }, hide, remove));
	swatches.setAttribute('aria-labelledby', 'rs-col');
	swatches.removeAttribute('aria-label');
	// Tab stays in the panel; Escape returns to the run's chip (rebuilt if the settings changed it).
	popover(anchor, body, { label: `Settings for ${ctx.nameOf(id)}`, cls: 'pop-run', trap: true, back });
}

/**
 * The time axis as one dropdown (Time since start, Clock time, Match at OD) with the OD level field beside it while
 * Match at OD is chosen. Returns { el, update() }.
 */
export function timeControl(ctx, metricOf = null) {
	// Match at OD matches on the measure the chart shows (one OD angle), not always OD 90°.
	const mm = () => {
		const m = metricOf ? metricOf() : null;
		return m && m !== 'od*' && /^od/.test(m) ? m : ctx.report().matchMetric;
	};
	const sel = h('select', { class: 'sel', 'aria-label': 'Time axis', title: 'Time axis: how runs line up' },
		h('option', { value: 'start' }, 'Time since start'),
		h('option', { value: 'clock' }, 'Clock time'),
		h('option', { value: 'match' }, 'Match at OD'));
	sel.addEventListener('change', () => {
		const { report, reset } = R.setAlign(ctx.report(), sel.value);
		ctx.commit(sel.value === 'match' ? { ...report, matchMetric: mm() } : report);
		if (reset) ctx.toast('Fixed time spans were reset because the time axis changed');
	});
	const level = h('input', {
		type: 'number', class: 'level', step: 'any', min: '0', inputmode: 'decimal', 'aria-label': 'Match level (OD)',
		title: 'Each run’s time zero becomes the moment its OD (5-minute average) first reaches this level and stays there 5 minutes; empty = a level every run reaches', placeholder: 'auto',
	});
	const guide = () => {
		const v = Number(level.value);
		return level.value.trim() !== '' && v > 0 ? v : ctx.matchLevel();
	};
	level.addEventListener('focus', () => ctx.emit('matchGuide', { level: guide() }));
	level.addEventListener('input', () => ctx.emit('matchGuide', { level: guide() }));
	level.addEventListener('blur', () => ctx.emit('matchGuide', { level: null }));
	level.addEventListener('change', () => {
		const v = level.value.trim() === '' ? null : Number(level.value);
		const r = ctx.report();
		if (v !== null && !(v > 0)) return;
		if (v !== r.matchLevel || mm() !== r.matchMetric) ctx.commit({ ...r, matchLevel: v, matchMetric: mm(), x: null });
	});
	const wrap = h('label', { class: 'level-wrap', title: level.title }, h('span', { class: 'level-at' }, 'at OD'), level);
	const el = h('span', { class: 'time-ctl' }, sel, wrap);
	function update() {
		const r = ctx.report();
		sel.value = r.align;
		wrap.hidden = r.align !== 'match';
		if (document.activeElement !== level) {
			level.value = Number.isFinite(r.matchLevel) ? String(r.matchLevel) : '';
			const auto = ctx.matchLevel();
			level.placeholder = !Number.isFinite(r.matchLevel) && auto !== null ? ctx.fmt.num(auto) : 'auto';
		}
	}
	update();
	return { el, update };
}
