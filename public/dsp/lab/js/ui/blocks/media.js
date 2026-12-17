// Photos and video block: a drop zone and an Add button, then the report's photos and videos in time order as a strip
// (one row, scrolls sideways) or a grid. Clicking an item moves the chart cursor to it; the enlarge button opens the
// viewer. The item at the chart cursor is ringed and scrolled into view as the cursor moves.

import { registerBlock } from './index.js';
import { h, clear, segmented, iconButton, reducedMotion } from '../widgets.js';
import { reportMedia, mediaX, thumbSrc, describe, kindWord, clipLength, micon, mbutton, chooseFiles, pickAt, canAdd, notPlaced } from '../media-add.js';

registerBlock('media', { label: 'Photos and video', icon: 'media', create });

function create(ctx, block0) {
	let block = block0;
	const add = iconButton('plus', 'Add photos or video', () => chooseFiles(ctx), { label: true, cls: 'mb-add' });
	add.querySelector('span').textContent = 'Add';
	add.hidden = !canAdd(ctx);
	const layout = segmented([{ value: 'strip', label: 'Strip' }, { value: 'grid', label: 'Grid' }], block.layout || 'strip',
		(v) => ctx.patchBlock(block.id, { layout: v }), { label: 'Layout', cls: 'seg-sm' });
	const head = ctx.ui.header(block, { title: block.title, placeholder: 'Photos and video', controls: [add, layout.el] });
	const body = h('div', { class: 'mb-body' });
	const el = h('div', { class: 'mb' }, head, body);
	let tiles = new Map(); // id -> li
	let sig = '';
	let currentId = null;

	function drop() {
		if (!canAdd(ctx)) return h('p', { class: 'mb-none' }, 'Photos and video are added by the class and the organisers');
		const zone = h('button', { type: 'button', class: 'mb-drop', onclick: () => chooseFiles(ctx) },
			micon('upload', 28),
			h('span', { class: 'mb-drop-t' }, 'Drop photos or video here'),
			h('span', { class: 'mb-drop-s' }, 'or choose files · placed on the charts by the time they were taken'));
		return zone;
	}

	function scrollToChart() {
		const c = document.querySelector('.block-chart .chart');
		if (!c) return;
		const r = c.getBoundingClientRect();
		const foot = document.querySelector('.foot');
		const bottom = window.innerHeight - (foot ? foot.getBoundingClientRect().height : 0);
		if (r.bottom < 60 || r.top > bottom - 80) c.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
	}

	const outside = (m) => notPlaced(ctx, m);

	function tile(m) {
		const x = mediaX(ctx, m);
		const src = thumbSrc(ctx, m);
		const pic = h('span', { class: 'mb-pic' },
			src ? h('img', { src, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' }) : h('span', { class: 'mb-ph' }, micon(m.kind === 'video' ? 'video' : 'photo', 22)),
			m.kind === 'video' ? h('span', { class: 'mb-dur' }, micon('play', 10), m.durS > 0 ? clipLength(m.durS) : '') : null);
		// The name starts with the tile's visible text (length, time, caption), then the full description.
		const when = outside(m) ? ctx.fmt.clock(m.atMs + (m.shiftS || 0) * 1000) : x !== null ? ctx.fmt.x(x) : '–';
		const seen = [m.kind === 'video' && m.durS > 0 ? clipLength(m.durS) : '', when, m.caption || ''].filter(Boolean).join(' ');
		const main = h('button', {
			type: 'button', class: 'mb-tile', 'aria-label': `${seen}, ${describe(ctx, m)}. Move the chart cursor here`, title: m.caption || m.name || kindWord(m),
			onclick: () => {
				const xx = mediaX(ctx, m);
				if (xx === null) return;
				if (xx < ctx.view()[0] || xx > ctx.view()[1]) {
					const [a, b] = ctx.view();
					const w = b - a;
					ctx.setRange([xx - w / 2, xx + w / 2]);
				}
				ctx.setCursor(xx, 'media-block');
				ctx.emit('media:peek', { id: m.id });
				markCurrent(m.id, false);
				scrollToChart();
			},
		}, pic, ' ',
		h('span', { class: 'mb-cap' },
			h('span', { class: 'mb-run', style: { background: ctx.colourVar(m.runId) }, 'aria-hidden': 'true' }),
			h('span', { class: 'mb-x' }, when), ' ',
			m.caption ? h('span', { class: 'mb-c' }, m.caption) : null));
		const big = mbutton('expand', `Open ${kindWord(m).toLowerCase()}`, () => ctx.openMedia(m.id), { cls: 'ib-sm mb-big' });
		big.setAttribute('aria-label', `Open: ${describe(ctx, m)}`);
		return h('li', { class: 'mb-item', dataset: { id: m.id }, style: { '--c': ctx.colourVar(m.runId) } }, main, big);
	}

	function render() {
		add.hidden = !canAdd(ctx);
		// Items whose time matches no run go last, under their own label.
		const all = reportMedia(ctx);
		const items = [...all.filter((m) => !outside(m)), ...all.filter(outside)];
		const s = JSON.stringify([block.layout, canAdd(ctx), items.map((m) => [m.id, m.atMs, m.shiftS, m.runId, m.caption, m.thumb ? 1 : 0, m.thumbFile]),
			ctx.report().runs.map((r) => [r.id, r.colour, r.name]), ctx.report().align, [...ctx.runs().keys()]]);
		layout.set(block.layout || 'strip');
		if (s === sig) return markRange();
		sig = s;
		const hadFocus = el.contains(document.activeElement) ? document.activeElement.closest('.mb-item')?.dataset.id : null;
		const focusBig = hadFocus && document.activeElement.classList.contains('mb-big');
		const scroller = body.querySelector('.mb-list');
		const keepScroll = scroller ? scroller.scrollLeft : 0;
		clear(body);
		tiles = new Map();
		if (!items.length) {
			body.append(drop());
			return;
		}
		const ul = h('ul', { class: `mb-list mb-${block.layout === 'grid' ? 'grid' : 'strip'}`, 'aria-label': `${items.length} photos and videos in time order` });
		let sep = false;
		for (const m of items) {
			if (!sep && outside(m)) {
				sep = true;
				ul.append(h('li', { class: 'mb-sep', 'aria-hidden': 'true' }, h('span', null, 'Not placed')));
			}
			const li = tile(m);
			if (sep) li.classList.add('is-unplaced');
			tiles.set(m.id, li);
			ul.append(li);
		}
		if (canAdd(ctx)) ul.append(h('li', { class: 'mb-item mb-more' }, h('button', { type: 'button', class: 'mb-addtile', onclick: () => chooseFiles(ctx) }, micon('plus', 22), h('span', null, 'Add'))));
		body.append(ul);
		ul.scrollLeft = keepScroll;
		if (hadFocus && tiles.has(hadFocus)) tiles.get(hadFocus).querySelector(focusBig ? '.mb-big' : '.mb-tile').focus({ preventScroll: true });
		markRange();
		if (currentId) markCurrent(currentId, false);
	}

	// Items outside the visible time range are dimmed.
	function markRange() {
		const [a, b] = ctx.view();
		for (const m of reportMedia(ctx)) {
			const li = tiles.get(m.id);
			if (!li) continue;
			const x = mediaX(ctx, m);
			li.classList.toggle('is-out', x === null || x + (m.durS || 0) < a || x > b);
		}
	}

	function markCurrent(id, scroll) {
		if (currentId && tiles.get(currentId)) tiles.get(currentId).classList.remove('is-current');
		currentId = id;
		const li = id ? tiles.get(id) : null;
		if (!li) return;
		li.classList.add('is-current');
		const ul = li.parentElement;
		if (scroll && ul && ul.classList.contains('mb-strip')) {
			const l = li.offsetLeft - ul.offsetLeft, r = l + li.offsetWidth;
			if (l < ul.scrollLeft || r > ul.scrollLeft + ul.clientWidth) {
				ul.scrollTo({ left: Math.max(0, l - ul.clientWidth / 2 + li.offsetWidth / 2), behavior: reducedMotion() ? 'auto' : 'smooth' });
			}
		}
	}

	let raf = 0;
	ctx.on('cursor', ({ x, origin }) => {
		if (raf) cancelAnimationFrame(raf);
		raf = requestAnimationFrame(() => {
			raf = 0;
			const hit = x !== null ? pickAt(ctx, x) : null;
			markCurrent(hit ? hit.m.id : null, origin !== 'media-block');
		});
	});
	for (const ev of ['media', 'runs', 'report']) ctx.on(ev, () => render());
	ctx.on('range', () => markRange());
	render();

	return {
		el,
		update(b) {
			block = b;
			head.setTitle(b.title, 'Photos and video');
			render();
		},
		destroy() {
			if (raf) cancelAnimationFrame(raf);
		},
		menuItems() {
			return canAdd(ctx) ? [{ label: 'Add photos or video', icon: 'plus', onSelect: () => chooseFiles(ctx) }] : [];
		},
	};
}
