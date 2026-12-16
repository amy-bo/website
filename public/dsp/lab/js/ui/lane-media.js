// Media lane under every plot: a 22 px round thumbnail per photo or video at its effective time (ring in the run's
// colour), a bar for each video's length, and a count bubble where markers would overlap. Hover or focus previews in
// the peek; click or Enter opens the viewer; drag sideways (or Alt+Left/Right, with Shift for hours) shifts the time.

import { cluster, formatShift } from '../core/media-time.js';
import { h, clear, popover, closePopover } from './widgets.js';
import { mediaX, thumbSrc, describe, kindWord, micon, shiftItems, pickAt, clipLength, canEdit } from './media-add.js';

const GAP_PX = 26;
let wantFocus = null; // { chartId, id } after a keyboard shift rebuilds the lane

/** Items of this plot's runs with their aligned x. */
function itemsIn(view) {
	const ids = new Set(view.runs.map((r) => r.ref.id));
	const out = [];
	for (const m of view.ctx.media()) {
		if (!ids.has(m.runId)) continue;
		const x = mediaX(view.ctx, m);
		if (x === null) continue;
		out.push({ atMs: x * 1000, shiftS: 0, durS: m.durS, m, x });
	}
	return out;
}

function face(ctx, m) {
	const src = thumbSrc(ctx, m);
	const f = h('span', { class: `ml-face ${src ? '' : 'is-empty'}`, style: { '--c': ctx.colourVar(m.runId) } });
	if (src) f.append(h('img', { src, alt: '', draggable: 'false', decoding: 'async' }));
	else f.append(micon(m.kind === 'video' ? 'video' : 'photo', 12));
	return f;
}

/** A popover listing a cluster's items (thumbnails); choosing one opens the viewer. */
function showCluster(anchor, ctx, items) {
	const grid = h('div', { class: 'ml-pop-grid', role: 'list' });
	for (const m of items.slice(0, 24)) {
		const src = thumbSrc(ctx, m);
		grid.append(h('div', { role: 'listitem' }, h('button', {
			type: 'button', class: 'ml-pop-item', 'aria-label': describe(ctx, m), title: describe(ctx, m),
			style: { '--c': ctx.colourVar(m.runId) },
			onclick: () => { closePopover(); ctx.openMedia(m.id); },
			onpointerenter: () => ctx.emit('media:peek', { id: m.id }),
			onfocus: () => ctx.emit('media:peek', { id: m.id }),
		}, src ? h('img', { src, alt: '' }) : micon(m.kind === 'video' ? 'video' : 'photo', 18),
		m.kind === 'video' && m.durS > 0 ? h('span', { class: 'ml-pop-dur' }, clipLength(m.durS)) : null)));
	}
	const xs = items.map((m) => mediaX(ctx, m)).filter(Number.isFinite);
	const zoom = h('button', {
		type: 'button', class: 'btn btn-sm btn-quiet',
		onclick: () => {
			closePopover();
			const a = Math.min(...xs), b = Math.max(...xs);
			const pad = Math.max(120, (b - a) * 0.25);
			ctx.setRange([a - pad, b + pad]);
		},
	}, 'Zoom to these');
	const body = h('div', { class: 'ml-pop' },
		h('div', { class: 'ml-pop-head' }, h('span', null, `${items.length} ${items.every((m) => m.kind === 'video') ? 'videos' : items.some((m) => m.kind === 'video') ? 'photos and videos' : 'photos'}`), zoom),
		grid, items.length > 24 ? h('p', { class: 'muted' }, `and ${items.length - 24} more`) : null);
	popover(anchor, body, { label: 'Photos and video here', cls: 'pop-ml', onClose: () => ctx.emit('media:peek', null) });
}

function createLane(el, view0) {
	let view = view0;
	const ctx = view.ctx;
	el.setAttribute('role', 'group');
	el.setAttribute('aria-label', 'Photos and video');
	const tip = h('div', { class: 'ml-tip', hidden: true, 'aria-hidden': 'true' });
	let groups = [];
	let buttons = [];
	let drag = null;
	let focusIdx = 0;

	const pxOf = (x) => view.xToPx(x);

	function draw() {
		const keepFocus = el.contains(document.activeElement) ? document.activeElement.dataset.id : null;
		clear(el);
		el.append(h('span', { class: 'lane-tag', 'aria-hidden': 'true' }, 'Photos'));
		const items = itemsIn(view);
		// Video length bars first, under the markers.
		for (const it of items) {
			if (!(it.m.durS > 0)) continue;
			const a = pxOf(it.x), b = pxOf(it.x + it.m.durS);
			if (b < 0 || a > view.widthPx) continue;
			const l = Math.max(0, a), r = Math.min(view.widthPx, b);
			el.append(h('div', { class: 'ml-bar', 'aria-hidden': 'true', style: { transform: `translateX(${l}px)`, width: `${Math.max(3, r - l)}px`, background: ctx.colourVar(it.m.runId) } }));
		}
		groups = cluster(items, view.x0 * 1000, view.x1 * 1000, view.widthPx, GAP_PX).map((g) => ({
			x: g.xMs / 1000, items: g.items.map((p) => p.m),
		}));
		buttons = groups.map((g, i) => {
			const first = g.items[0];
			const many = g.items.length > 1;
			const label = many ? `${g.items.length} photos and videos near ${ctx.fmt.x(g.x)}` : describe(ctx, first);
			const b = h('button', {
				type: 'button', class: `ml-m ${many ? 'ml-many' : ''}`, tabindex: '-1', 'aria-label': label.slice(0, 240),
				dataset: { id: first.id, i: String(i) }, style: { transform: `translateX(${pxOf(g.x)}px)` },
			}, face(ctx, first), many ? h('span', { class: 'ml-count' }, String(g.items.length)) : null);
			b.addEventListener('pointerenter', () => hoverOn(g, b));
			b.addEventListener('pointerleave', () => { if (!drag) hoverOff(); });
			b.addEventListener('focus', () => { focusIdx = i; hoverOn(g, b); });
			b.addEventListener('blur', () => hoverOff());
			b.addEventListener('pointerdown', (e) => onDown(e, g, b));
			b.addEventListener('click', (e) => {
				if (b.dataset.dragged === '1') { b.dataset.dragged = ''; e.preventDefault(); return; }
				if (many) showCluster(b, ctx, g.items);
				else ctx.openMedia(first.id);
			});
			b.addEventListener('keydown', (e) => onKey(e, g, i));
			el.append(b);
			return b;
		});
		el.append(tip);
		// Roving tab stop: the focused or wanted marker, else the first one.
		let at = buttons.findIndex((b) => b.dataset.id === keepFocus || (wantFocus && wantFocus.chartId === view.chartId && groups[+b.dataset.i].items.some((m) => m.id === wantFocus.id)));
		const found = at >= 0;
		if (!found) at = Math.min(focusIdx, buttons.length - 1);
		if (buttons[at]) {
			buttons[at].tabIndex = 0;
			// Only refocus the same item, never a neighbour (a later key press would move the wrong one).
			if (found && (keepFocus || (wantFocus && wantFocus.chartId === view.chartId))) buttons[at].focus({ preventScroll: true });
		}
		if (found && wantFocus && wantFocus.chartId === view.chartId) wantFocus = null;
	}

	function hoverOn(g, b) {
		ctx.emit('media:peek', { id: g.items[0].id, ids: g.items.map((m) => m.id) });
		ctx.setHoverRun(g.items[0].runId);
		if (g.items.length > 1 || drag) return;
		showTip(b, `${kindWord(g.items[0])} · ${ctx.fmt.x(g.x)}`);
	}

	function hoverOff() {
		tip.hidden = true;
		ctx.emit('media:peek', null);
		ctx.setHoverRun(null);
	}

	function showTip(b, text) {
		tip.textContent = text;
		tip.hidden = false;
		const px = parseFloat(/translateX\(([-\d.]+)px\)/.exec(b.style.transform)?.[1] || '0');
		const w = tip.offsetWidth;
		tip.style.transform = `translateX(${Math.max(-8, Math.min(view.widthPx - w + 8, px - w / 2))}px)`;
	}

	// ----- drag to shift -----
	function onDown(e, g, b) {
		if (e.button !== 0 || !g.items.every((m) => canEdit(ctx, m))) return;
		drag = { g, b, x0: e.clientX, y0: e.clientY, px: pxOf(g.x), moved: false, id: e.pointerId, dS: 0 };
		b.setPointerCapture(e.pointerId);
		b.addEventListener('pointermove', onMove);
		b.addEventListener('pointerup', onUp);
		b.addEventListener('pointercancel', onCancel);
	}

	function onMove(e) {
		if (!drag || e.pointerId !== drag.id) return;
		const dx = e.clientX - drag.x0;
		if (!drag.moved) {
			if (Math.abs(dx) < 5) return;
			if (e.pointerType === 'touch' && Math.abs(e.clientY - drag.y0) > Math.abs(dx)) return endDrag();
			drag.moved = true;
			drag.b.classList.add('is-dragging');
			el.classList.add('is-dragging');
		}
		const spanPerPx = (view.x1 - view.x0) / Math.max(1, view.widthPx);
		const step = spanPerPx > 30 ? 60 : 1;
		drag.dS = Math.round((dx * spanPerPx) / step) * step;
		const px = drag.px + drag.dS / spanPerPx;
		drag.b.style.transform = `translateX(${px}px)`;
		const n = drag.g.items.length;
		showTip(drag.b, `${formatShift(drag.dS)}${n > 1 ? ` · ${n} items` : ''}`);
		ctx.setCursor(drag.g.x + drag.dS, 'media');
		ctx.emit('media:peek', { id: drag.g.items[0].id, x: drag.g.x + drag.dS });
	}

	function endDrag() {
		if (!drag) return null;
		const d = drag;
		d.b.removeEventListener('pointermove', onMove);
		d.b.removeEventListener('pointerup', onUp);
		d.b.removeEventListener('pointercancel', onCancel);
		d.b.classList.remove('is-dragging');
		el.classList.remove('is-dragging');
		drag = null;
		return d;
	}

	function onUp(e) {
		const d = endDrag();
		if (!d || !d.moved) return;
		d.b.dataset.dragged = '1';
		setTimeout(() => { d.b.dataset.dragged = ''; }, 0);
		tip.hidden = true;
		if (d.dS) {
			wantFocus = null;
			shiftItems(ctx, d.g.items, d.dS, { toast: true });
			ctx.announce(`Moved ${formatShift(d.dS)}`);
		} else draw();
		e.preventDefault();
	}

	function onCancel() {
		const d = endDrag();
		if (d && d.moved) draw();
		tip.hidden = true;
	}

	// ----- keyboard -----
	function onKey(e, g, i) {
		const k = e.key;
		if ((k === 'ArrowLeft' || k === 'ArrowRight') && e.altKey) {
			e.preventDefault();
			e.stopPropagation();
			if (!g.items.every((m) => canEdit(ctx, m))) {
				ctx.announce('Only the person who added it can move it');
				return;
			}
			const dS = (k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 3600 : 60);
			wantFocus = { chartId: view.chartId, id: g.items[0].id };
			shiftItems(ctx, g.items, dS);
			const m = ctx.media().find((x) => x.id === g.items[0].id);
			ctx.announce(`${kindWord(g.items[0])} moved ${formatShift(dS)}, ${formatShift(m ? m.shiftS : 0)} in total`);
			if (m) {
				const x = mediaX(ctx, m);
				if (Number.isFinite(x)) {
					// Keep the item in view: the window follows it.
					const [a, b] = ctx.view();
					const pad = (b - a) * 0.05;
					if (x < a + pad || x > b - pad) {
						const d = x < a + pad ? x - (a + pad) : x - (b - pad);
						ctx.setRange([a + d, b + d]);
					}
					ctx.setCursor(x, 'media');
				}
			}
			return;
		}
		let j = -1;
		if (k === 'ArrowLeft') j = i - 1;
		else if (k === 'ArrowRight') j = i + 1;
		else if (k === 'Home') j = 0;
		else if (k === 'End') j = buttons.length - 1;
		else if (k === 'Escape') { ctx.emit('media:peek', null); return; }
		else return;
		e.preventDefault();
		e.stopPropagation();
		if (j < 0 || j >= buttons.length) return;
		buttons.forEach((b, n) => { b.tabIndex = n === j ? 0 : -1; });
		buttons[j].focus();
	}

	draw();
	return {
		update(v) {
			view = v;
			if (!drag) draw();
		},
		destroy() {
			endDrag();
			clear(el);
		},
	};
}

/** Wire this slice into the page. */
export function install(ctx) {
	ctx.lanes.register('media', {
		order: 40,
		height: 30,
		label: 'Photos and video',
		visible: (view) => view.block.show.media !== false && view.ctx.media().some((m) => view.runs.some((r) => r.ref.id === m.runId)),
		create: createLane,
	});
	// Enter on a chart opens the photo or video at its cursor.
	ctx.on('chart:enter', ({ x, tolS, runIds }) => {
		const hit = pickAt(ctx, x, Math.max(tolS || 0, 60) * 1000);
		if (hit && (!runIds || runIds.includes(hit.m.runId))) ctx.openMedia(hit.m.id);
	});
}
