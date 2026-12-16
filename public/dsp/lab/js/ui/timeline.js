// Time map (sticky bottom; directly under the first chart when something else follows it): overview of every visible run over the full range, a brush for the visible range,
// ticks for critical events and dots for photos and video. Keyboard: two sliders for the range start and end.

import { buildLines, robustExtent } from './chart.js';
import * as S from '../core/series.js';
import { clampRange, isFull, zoomAt } from './zoom-math.js';
import { h, icon } from './widgets.js';

const MIN_SPAN_S = 60;

/** Make the timeline in `host`; returns { update() }. */
export function createTimeline(host, ctx) {
	const canvas = h('canvas', { class: 'tl-canvas', 'aria-hidden': 'true' });
	const shadeL = h('div', { class: 'tl-shade tl-shade-l' });
	const shadeR = h('div', { class: 'tl-shade tl-shade-r' });
	const brush = h('div', { class: 'tl-brush' });
	const hA = h('div', { class: 'tl-handle tl-a', role: 'slider', tabindex: '0', 'aria-label': 'Visible range start' });
	const hB = h('div', { class: 'tl-handle tl-b', role: 'slider', tabindex: '0', 'aria-label': 'Visible range end' });
	const cursor = h('div', { class: 'tl-cursor', hidden: true });
	const track = h('div', { class: 'tl-track' }, canvas, shadeL, shadeR, brush, cursor, hA, hB);
	// Zoom without dragging: +/- beside the track zoom about the cursor (when in view) or the middle.
	const zb = (name, text, f) => h('button', { type: 'button', class: 'ib ib-sm tl-zoom', 'aria-label': text, title: text, onclick: () => zoom(f) }, icon(name, 16));
	const zOut = zb('minus', 'Zoom out', 2);
	const zIn = zb('plus', 'Zoom in', 0.5);
	// Hide: the map can be shown again from a chart's ⋯ menu (Show > Time map).
	const hideB = h('button', { type: 'button', class: 'ib ib-sm tl-hide', 'aria-label': 'Hide the time map', title: 'Hide the time map (show it again from a chart’s ⋯ menu)',
		onclick: () => ctx.commit({ ...ctx.report(), map: false }) }, icon('close', 16));
	const el = h('section', { class: 'timeline', 'aria-label': 'Time map' }, track, h('div', { class: 'tl-zooms' }, zOut, zIn, hideB));
	host.append(el);

	let full = [0, 1];
	let view = [0, 1];
	let w = 0;
	const xToPx = (x) => ((x - full[0]) / (full[1] - full[0])) * w;
	const pxToX = (px) => full[0] + (px / w) * (full[1] - full[0]);

	function zoom(f) {
		const v = ctx.view();
		const cx = ctx.cursorX();
		const x = cx !== null && cx >= v[0] && cx <= v[1] ? cx : (v[0] + v[1]) / 2;
		ctx.setRange(zoomAt(v, ctx.fullRange(), x, f, MIN_SPAN_S));
	}

	function chartBlock() {
		return ctx.report().blocks.find((b) => b.type === 'chart') || { metric: 'od90', norm: 'raw', smoothS: 0, scale: 'linear', show: {} };
	}

	function draw() {
		const ht = track.clientHeight;
		w = track.clientWidth;
		if (!w || !ht) return;
		const d = window.devicePixelRatio || 1;
		canvas.width = Math.round(w * d);
		canvas.height = Math.round(ht * d);
		canvas.style.width = `${w}px`;
		canvas.style.height = `${ht}px`;
		const c = canvas.getContext('2d');
		c.scale(d, d);
		c.clearRect(0, 0, w, ht);
		full = ctx.fullRange();
		const b = chartBlock();
		const blk = { ...b, metric: b.metric === 'od*' ? 'od90' : b.metric, multi: false, extra: [], runM: {}, norm: 'raw', smoothS: 0 };
		const { lines } = buildLines(ctx, blk);
		const px = Math.max(50, Math.round(w));
		const decs = lines.map((l) => ({ l, d: S.decimate(l.tr.t, l.tr.v, full[0] - l.offsetS, full[1] - l.offsetS + 1, px) }));
		const vals = [];
		for (const { d: dd } of decs) for (const v of dd.v) if (Number.isFinite(v)) vals.push(v);
		let [lo, hi] = robustExtent(vals) || [0, 1];
		if (!(hi > lo)) hi = lo + 1;
		const top = 8;
		const bottom = ht - 8;
		const y = (v) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
		c.save();
		c.beginPath();
		c.rect(0, 2, w, ht - 4);
		c.clip();
		c.lineWidth = 1.25;
		c.lineJoin = 'round';
		for (const { l, d: dd } of decs) {
			c.strokeStyle = ctx.colourOf(l.runId, l.dimmed ? 0.4 : 0.9);
			c.beginPath();
			let on = false;
			for (let i = 0; i < dd.t.length; i++) {
				const v = dd.v[i];
				if (!Number.isFinite(v)) { on = false; continue; }
				const xx = xToPx(dd.t[i] + l.offsetS);
				if (on) c.lineTo(xx, y(v));
				else { c.moveTo(xx, y(v)); on = true; }
			}
			c.stroke();
		}
		c.restore();
		// Critical events (ticks along the top) and media (dots along the bottom).
		c.fillStyle = ctx.token('ink2', 0.8);
		for (const r of ctx.visibleRuns()) {
			for (const e of r.run.log || []) {
				if (e.cat !== 'critical' && e.cat !== 'fault') continue;
				const xx = xToPx(e.t + r.offsetS);
				if (xx < 0 || xx > w) continue;
				c.fillRect(Math.round(xx), 0, 1, 6);
			}
			for (const m of ctx.media()) {
				if (m.runId !== r.ref.id) continue;
				const xx = xToPx((m.atMs + (m.shiftS || 0) * 1000 - r.run.t0Ms) / 1000 + r.offsetS);
				if (!(xx >= 0 && xx <= w)) continue;
				c.beginPath();
				c.arc(xx, ht - 4, 2.5, 0, Math.PI * 2);
				c.fill();
			}
		}
		place();
	}

	function place() {
		view = ctx.view();
		w = track.clientWidth;
		const a = Math.max(0, xToPx(view[0]));
		const b = Math.min(w, xToPx(view[1]));
		brush.style.transform = `translateX(${a}px)`;
		brush.style.width = `${Math.max(2, b - a)}px`;
		shadeL.style.width = `${a}px`;
		shadeR.style.transform = `translateX(${b}px)`;
		shadeR.style.width = `${Math.max(0, w - b)}px`;
		hA.style.transform = `translateX(${a - 12}px)`;
		hB.style.transform = `translateX(${b - 12}px)`;
		const zoomed = !isFull(view, full);
		el.classList.toggle('is-zoomed', zoomed);
		zOut.disabled = !zoomed;
		zIn.disabled = view[1] - view[0] <= MIN_SPAN_S * 1.01;
		for (const [hd, v] of [[hA, view[0]], [hB, view[1]]]) {
			hd.setAttribute('aria-valuemin', String(Math.round(full[0])));
			hd.setAttribute('aria-valuemax', String(Math.round(full[1])));
			hd.setAttribute('aria-valuenow', String(Math.round(v)));
			hd.setAttribute('aria-valuetext', ctx.fmt.xLong(v));
		}
		const cx = ctx.cursorX();
		cursor.hidden = cx === null || cx < full[0] || cx > full[1];
		if (!cursor.hidden) cursor.style.transform = `translateX(${Math.round(xToPx(cx))}px)`;
	}

	// ----- pointer -----
	let drag = null;
	track.addEventListener('pointerdown', (e) => {
		if (e.button !== 0 && e.pointerType === 'mouse') return;
		const r = track.getBoundingClientRect();
		const px = e.clientX - r.left;
		const a = xToPx(view[0]);
		const b = xToPx(view[1]);
		let kind = 'new';
		if (e.target === hA || Math.abs(px - a) < 12) kind = 'a';
		else if (e.target === hB || Math.abs(px - b) < 12) kind = 'b';
		else if (px > a && px < b && !isFull(view, full)) kind = 'move';
		drag = { kind, px0: px, v0: view.slice(), moved: false };
		track.setPointerCapture(e.pointerId);
		e.preventDefault();
	});
	track.addEventListener('pointermove', (e) => {
		if (!drag) return;
		const r = track.getBoundingClientRect();
		const px = Math.max(0, Math.min(w, e.clientX - r.left));
		if (Math.abs(px - drag.px0) > 3) drag.moved = true;
		if (!drag.moved) return;
		const dx = pxToX(px) - pxToX(drag.px0);
		let nr;
		if (drag.kind === 'move') nr = clampRange([drag.v0[0] + dx, drag.v0[1] + dx], full, 0);
		else if (drag.kind === 'a') nr = clampRange([Math.min(pxToX(px), drag.v0[1] - MIN_SPAN_S), drag.v0[1]], full, MIN_SPAN_S);
		else if (drag.kind === 'b') nr = clampRange([drag.v0[0], Math.max(pxToX(px), drag.v0[0] + MIN_SPAN_S)], full, MIN_SPAN_S);
		else nr = clampRange([pxToX(Math.min(px, drag.px0)), pxToX(Math.max(px, drag.px0))], full, MIN_SPAN_S);
		ctx.setRange(nr, { live: true });
	});
	const end = (e) => {
		if (!drag) return;
		const d = drag;
		drag = null;
		if (!d.moved) {
			// A tap outside the window centres it there; a tap inside sets the cursor.
			const x = pxToX(d.px0);
			const span = view[1] - view[0];
			if (!isFull(view, full) && (x < view[0] || x > view[1])) ctx.setRange(clampRange([x - span / 2, x + span / 2], full, MIN_SPAN_S));
			else ctx.setCursor(x, 'timeline');
			return;
		}
		if (e.type === 'pointercancel') return ctx.setRange(d.v0);
		ctx.setRange(ctx.view());
	};
	track.addEventListener('pointerup', end);
	track.addEventListener('pointercancel', end);
	track.addEventListener('dblclick', () => ctx.setRange(null));

	// ----- keyboard -----
	const onKey = (which) => (e) => {
		const span = full[1] - full[0];
		const stepS = span * (e.shiftKey ? 0.1 : 0.01);
		let [a, b] = ctx.view();
		let v = which === 'a' ? a : b;
		if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') v -= stepS;
		else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') v += stepS;
		else if (e.key === 'Home') v = which === 'a' ? full[0] : a + MIN_SPAN_S;
		else if (e.key === 'End') v = which === 'a' ? b - MIN_SPAN_S : full[1];
		else return;
		e.preventDefault();
		if (which === 'a') a = Math.max(full[0], Math.min(v, b - MIN_SPAN_S));
		else b = Math.min(full[1], Math.max(v, a + MIN_SPAN_S));
		ctx.setRange([a, b]);
	};
	hA.addEventListener('keydown', onKey('a'));
	hB.addEventListener('keydown', onKey('b'));

	// ----- updates -----
	let raf = 0;
	const schedule = () => {
		if (raf) return;
		raf = requestAnimationFrame(() => {
			raf = 0;
			draw();
		});
	};
	ctx.on('range', ({ live }) => (live ? place() : schedule()));
	ctx.on('runs', schedule);
	ctx.on('theme', schedule);
	ctx.on('media', schedule);
	ctx.on('cursor', () => place());
	new ResizeObserver(schedule).observe(track);

	return { update: schedule, el };
}
