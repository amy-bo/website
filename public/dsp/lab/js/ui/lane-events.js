// Event lane: a diamond per log entry of the page's chosen categories, under every chart, aligned to its x axis.
// Hover shows the message; click turns that marker's entries into vertical lines on the chart (click again: off);
// hovering a line shows its entry. The full list is a Log section's job. Markers closer than 14 px merge into a count.

import { register } from './lanes.js';
import { h, clear } from './widgets.js';
import { entryKey, shownFor, toggle, onChange } from './log-lines.js';

const MERGE_PX = 14;
// Plural names for a bubble of one category ('39 lab actions').
const ONE = { critical: 'setting change', fault: 'fault', lab: 'lab action', presence: 'visit to the lab', job: 'job start or stop', system: 'system message' };
const PLURAL = { critical: 'setting changes', fault: 'faults', lab: 'lab actions', presence: 'visits to the lab', job: 'job starts and stops', system: 'system messages' };

/** '39 lab actions'; a mixed bubble: '39 log entries: 30 lab actions, 9 setting changes'. */
export function bubbleText(items) {
	const by = new Map();
	for (const it of items) by.set(it.entry.cat, (by.get(it.entry.cat) || 0) + 1);
	const name = (c, k) => (k === 1 ? ONE[c] || 'other entry' : PLURAL[c] || 'other entries');
	const n = items.length;
	if (by.size === 1) {
		const c = [...by.keys()][0];
		return PLURAL[c] ? `${n} ${PLURAL[c]}` : `${n} log entries`;
	}
	const parts = [...by.entries()].sort((p, q) => q[1] - p[1]).map(([c, k]) => `${k} ${name(c, k)}`);
	return `${n} log entries: ${parts.slice(0, 3).join(', ')}${parts.length > 3 ? ', …' : ''}`;
}

function entriesIn(view) {
	const cats = view.ctx.eventCats();
	const out = [];
	for (const r of view.runs) {
		(r.run.log || []).forEach((entry, index) => {
			if (!cats.includes(entry.cat)) return;
			const x = entry.t + r.offsetS;
			if (x < view.x0 || x > view.x1) return;
			out.push({ x, px: view.xToPx(x), runId: r.ref.id, entry, index });
		});
	}
	return out.sort((a, b) => a.px - b.px);
}

function cluster(items) {
	const groups = [];
	for (const it of items) {
		const g = groups[groups.length - 1];
		if (g && it.px - g.px1 < MERGE_PX) {
			g.items.push(it);
			g.px1 = it.px;
		} else groups.push({ px0: it.px, px1: it.px, items: [it] });
	}
	return groups;
}

register('events', {
	order: 60,
	height: 22,
	label: 'Log',
	visible: (view) => view.block.show.events && view.runs.some((r) => (r.run.log || []).length),
	create(el, view0) {
		el.setAttribute('aria-label', 'Log');
		el.setAttribute('role', 'group');
		let view = view0;
		const tipEl = h('div', { class: 'ev-tip', hidden: true });
		const off = onChange((chartId) => { if (chartId === view.chartId) draw(); });
		const keysOf = (items) => items.map((it) => entryKey(it.runId, it.entry));
		const draw = () => {
			clear(el);
			el.append(h('span', { class: 'lane-tag', 'aria-hidden': 'true' }, 'Log'), tipEl);
			const ctx = view.ctx;
			for (const g of cluster(entriesIn(view))) {
				const first = g.items[0];
				const px = (g.px0 + g.px1) / 2;
				const many = g.items.length > 1;
				const label = many ? `${bubbleText(g.items)} near ${ctx.fmt.x(first.x)}` : `${ctx.shortName ? ctx.shortName(first.runId) : ctx.nameOf(first.runId)}, ${ctx.fmt.x(first.x)}: ${first.entry.msg}`;
				const on = keysOf(g.items).every((k) => shownFor(view.chartId).has(k));
				const b = h('button', {
					type: 'button', class: `ev ${many ? 'ev-many' : ''} ${first.entry.cat === 'fault' ? 'ev-fault' : ''} ${on ? 'is-on' : ''}`, tabindex: '-1',
					'aria-pressed': String(on), title: `${on ? 'Hide' : 'Show'} ${many ? 'these entries' : 'this entry'} as lines on the chart`,
					'aria-label': `${label.slice(0, 180)}. ${on ? 'Hide' : 'Show'} as lines`, style: { transform: `translateX(${px}px)` },
				},
				many ? h('span', { class: 'ev-count' }, String(g.items.length)) : h('span', { class: 'ev-d' }),
				h('span', { class: 'ev-u', style: { background: ctx.colourVar(first.runId) } }));
				b.addEventListener('click', () => toggle(view.chartId, keysOf(g.items)));
				b.addEventListener('pointerenter', () => {
					tipEl.textContent = many ? bubbleText(g.items) : first.entry.msg;
					tipEl.hidden = false;
					const w = tipEl.offsetWidth;
					tipEl.style.transform = `translateX(${Math.max(0, Math.min(view.widthPx - w, px - w / 2))}px)`;
					ctx.setHoverRun(first.runId);
				});
				b.addEventListener('pointerleave', () => {
					tipEl.hidden = true;
					ctx.setHoverRun(null);
				});
				el.append(b);
			}
		};
		draw();
		return {
			update(v) {
				view = v;
				draw();
			},
			destroy() {
				off();
				clear(el);
			},
		};
	},
});
