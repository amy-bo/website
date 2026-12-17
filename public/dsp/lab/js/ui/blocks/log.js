// Log block: every visible run's log merged in aligned-time order. Category chips with counts, search with
// highlighted hits, a debug toggle, pins kept at the top. Click or Enter on an entry moves the cursor on every chart.
// The first log block on the page also drives the chart event lane (ctx.setEventCats) and answers 'log:focus'.

import { registerBlock } from './index.js';
import { h, clear, icon, reducedMotion, keepFocus } from '../widgets.js';

let descSeq = 0;

const CAP = 300;
const MAX_PINS = 50;
const SEARCH_MS = 500;

/** '72.0 h' (one decimal; '−0.5 h' before time zero). */
export function logHours(xS) {
	if (!Number.isFinite(xS)) return '';
	const a = Math.round((Math.abs(xS) / 3600) * 10) / 10;
	return `${xS < 0 && a > 0 ? '−' : ''}${a.toFixed(1)} h`;
}

registerBlock('log', { label: 'Log', icon: 'log', create });

/** Stored key of an entry: `${runId}|${iso}` (iso, else the time in seconds). */
function keyOf(runId, e) {
	return `${runId}|${e.iso || e.t}`;
}

function isDebug(e) {
	return String(e.level || '').toLowerCase() === 'debug';
}

/** Split text around case-insensitive hits of q into text nodes and <mark>s (matched on the original text, so
 * letters whose lower case is longer, such as 'İ', cannot shift the marks). */
function highlighted(text, q) {
	if (!q) return [text];
	const out = [];
	const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
	let at = 0;
	for (let m = re.exec(text); m && out.length < 200; m = re.exec(text)) {
		if (!m[0].length) {
			re.lastIndex++;
			continue;
		}
		if (m.index > at) out.push(text.slice(at, m.index));
		out.push(h('mark', null, m[0]));
		at = m.index + m[0].length;
	}
	if (at < text.length) out.push(text.slice(at));
	return out;
}

function create(ctx, block0) {
	let block = block0;
	let q = block.q;
	let cap = CAP;
	let searchTimer = 0;
	let activeKey = null;
	let lastCats = null;

	const search = h('input', { type: 'search', class: 'inp log-search', placeholder: 'Search the log', 'aria-label': 'Search the log', value: q, spellcheck: 'false' });
	const searchWrap = h('label', { class: 'log-search-wrap' }, icon('search', 16), search);
	const head = ctx.ui.header(block, { title: block.title, placeholder: 'Log', controls: [searchWrap] });
	const chips = h('div', { class: 'log-chips', role: 'group', 'aria-label': 'Show categories' });
	const pinnedHost = h('div', { class: 'log-pinned' });
	const list = h('div', { class: 'log-list', role: 'list', 'aria-label': 'Log entries' });
	const allHead = h('div', { class: 'log-group', hidden: true }, 'All entries');
	const more = h('div', { class: 'log-more' });
	const scroller = h('div', { class: 'log-scroll' }, pinnedHost, allHead, list, more);
	const el = h('div', { class: 'lb' }, head, chips, scroller);

	search.addEventListener('input', () => {
		q = search.value;
		cap = CAP;
		render();
		clearTimeout(searchTimer);
		searchTimer = setTimeout(commitSearch, SEARCH_MS);
	});
	search.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') commitSearch();
		if (e.key === 'Escape' && search.value) {
			e.preventDefault();
			e.stopPropagation();
			search.value = '';
			q = '';
			render();
			commitSearch();
		}
	});
	search.addEventListener('blur', () => commitSearch());

	function commitSearch() {
		clearTimeout(searchTimer);
		const v = q.trim().slice(0, 200);
		if (v !== block.q) ctx.patchBlock(block.id, { q: v });
	}

	// ----- data -----

	/** Every entry of the visible runs: { key, runId, x, e }, by aligned time. */
	function allEntries() {
		const out = [];
		for (const r of ctx.visibleRuns()) {
			for (const e of r.run.log || []) out.push({ key: keyOf(r.ref.id, e), runId: r.ref.id, x: e.t + r.offsetS, e });
		}
		return out.sort((a, b) => a.x - b.x);
	}

	/** Category list (key, label) across visible runs, by priority. */
	function categories() {
		const m = new Map();
		for (const r of ctx.visibleRuns()) {
			for (const c of r.run.categories || []) {
				const cur = m.get(c.key);
				if (!cur || (c.priority || 99) < cur.priority) m.set(c.key, { key: c.key, label: c.label || c.key, priority: c.priority || 99 });
			}
			for (const e of r.run.log || []) if (e.cat && !m.has(e.cat)) m.set(e.cat, { key: e.cat, label: e.cat, priority: 99 });
		}
		return [...m.values()].sort((a, b) => a.priority - b.priority);
	}

	const showDebug = () => block.levels.includes('debug');
	const isFirst = () => {
		const first = ctx.report().blocks.find((b) => b.type === 'log');
		return !!first && first.id === block.id;
	};

	function passes(it, { useQ = true } = {}) {
		if (!showDebug() && isDebug(it.e)) return false;
		if (block.cats.length && !block.cats.includes(it.e.cat)) return false;
		const s = q.trim().toLowerCase();
		if (useQ && s && !String(it.e.msg || '').toLowerCase().includes(s)) return false;
		return true;
	}

	// ----- event lane -----

	function syncLane() {
		if (!isFirst()) return;
		// "All" keeps the lane at its default (key events); a choice of categories drives it.
		const want = block.cats.length ? block.cats : null;
		const sig = JSON.stringify(want);
		if (sig === lastCats) return;
		lastCats = sig;
		ctx.setEventCats(want);
	}

	// ----- chips -----

	function renderChips() {
		clear(chips);
		const entries = allEntries();
		const cats = categories();
		const counts = new Map();
		let debugN = 0;
		let total = 0;
		for (const it of entries) {
			if (isDebug(it.e)) debugN++;
			if (!showDebug() && isDebug(it.e)) continue;
			total++;
			counts.set(it.e.cat, (counts.get(it.e.cat) || 0) + 1);
		}
		if (!entries.length) {
			chips.hidden = true;
			return;
		}
		chips.hidden = false;
		// A chip press rebuilds the chips: focus comes back to the same chip (by its key).
		const chip = (label, n, pressed, onclick, cls = '', key = label) => h('button', {
			type: 'button', class: `lchip ${cls}`, 'aria-pressed': String(pressed), dataset: { cat: key },
			onclick: () => {
				const restore = keepFocus(() => chips.querySelector(`.lchip[data-cat="${CSS.escape(key)}"]`), () => chips.querySelector('.lchip'));
				onclick();
				restore();
			},
		}, h('span', { class: 'lchip-l' }, label), h('span', { class: 'lchip-n' }, String(n)));
		chips.append(chip('All', total, block.cats.length === 0, () => ctx.patchBlock(block.id, { cats: [] }), '', '*all'));
		for (const c of cats) {
			const n = counts.get(c.key) || 0;
			if (!n && !block.cats.includes(c.key)) continue;
			const on = block.cats.includes(c.key);
			chips.append(chip(c.label, n, on, () => {
				const next = on ? block.cats.filter((k) => k !== c.key) : [...block.cats, c.key];
				ctx.patchBlock(block.id, { cats: next });
			}, '', c.key));
		}
		if (debugN) {
			chips.append(h('span', { class: 'lchip-sep', 'aria-hidden': 'true' }));
			chips.append(chip('Debug', debugN, showDebug(), () => {
				ctx.patchBlock(block.id, { levels: showDebug() ? block.levels.filter((l) => l !== 'debug') : [...block.levels, 'debug'] });
			}, 'lchip-debug', '*debug'));
		}
	}

	// ----- rows -----

	const catLabel = new Map();

	function row(it, { pinned = false } = {}) {
		const ctxName = ctx.nameOf(it.runId);
		// Log times are always hours ('72.0 h'), never '3 d 0 h', so a long list reads down one scale.
		const when = ctx.report().align === 'clock' ? ctx.fmt.x(it.x) : logHours(it.x);
		const ms = Date.parse(it.e.iso);
		const clock = Number.isFinite(ms) ? ctx.fmt.clock(ms) + ' UTC' : '';
		const isPinned = block.pinned.includes(it.key);
		const cat = catLabel.get(it.e.cat) || it.e.cat || '';
		const level = String(it.e.level || '').toUpperCase();
		const warn = level === 'WARNING' || level === 'ERROR' || level === 'CRITICAL' || it.e.cat === 'fault';
		// The name is the visible text in its visible order (time, category, message); clock and run are extra context.
		const descId = `le-d${++descSeq}`;
		const main = h('button', {
			type: 'button', class: 'le-main', tabindex: '-1',
			'aria-describedby': descId,
			'aria-keyshortcuts': 'P',
		},
		h('span', { class: 'le-time', title: clock || null }, when), ' ',
		h('span', { class: `le-cat ${warn ? 'le-cat-warn' : ''}` }, cat), ' ',
		h('span', { class: 'le-msg' }, highlighted(String(it.e.msg || ''), q.trim())));
		const pin = h('button', {
			type: 'button', class: `ib ib-sm le-pin ${isPinned ? 'is-on' : ''}`, tabindex: '-1',
			'aria-pressed': String(isPinned), 'aria-label': 'Pin', title: isPinned ? 'Unpin' : 'Pin to the top',
		}, pinIcon());
		main.addEventListener('click', () => go(it, main));
		pin.addEventListener('click', () => togglePin(it.key));
		const r = h('div', {
			class: `le ${it.key === activeKey ? 'is-active' : ''} ${isPinned ? 'is-pinned' : ''}`, role: 'listitem',
			dataset: { key: it.key, pinned: pinned ? '1' : '' }, style: { '--c': ctx.colourVar(it.runId) },
		}, main, pin, h('span', { id: descId, hidden: true }, [clock, ctxName].filter(Boolean).join(', ')));
		r.addEventListener('pointerenter', () => ctx.setHoverRun(it.runId));
		r.addEventListener('pointerleave', () => ctx.setHoverRun(null));
		return r;
	}

	function pinIcon() {
		const svg = h('svg:svg', { viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false', class: 'icon' });
		svg.append(h('svg:path', { d: 'M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5zM12 14v6', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
		return svg;
	}

	function go(it, btn) {
		activeKey = it.key;
		for (const n of scroller.querySelectorAll('.le.is-active')) n.classList.remove('is-active');
		for (const n of scroller.querySelectorAll(`.le[data-key="${CSS.escape(it.key)}"]`)) n.classList.add('is-active');
		ctx.setCursor(it.x, 'log');
		ctx.announce(`Cursor at ${ctx.fmt.xLong(it.x)}`);
		const chart = document.querySelector('.block-chart');
		if (chart) {
			const r = chart.getBoundingClientRect();
			const vh = window.innerHeight;
			if (r.bottom < 60 || r.top > vh - 80) chart.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
		}
		if (btn) setRoving(btn);
	}

	function togglePin(key) {
		const on = block.pinned.includes(key);
		if (!on && block.pinned.length >= MAX_PINS) {
			ctx.toast(`At most ${MAX_PINS} pins`);
			return;
		}
		const keepFocus = document.activeElement && scroller.contains(document.activeElement);
		focusAfter = keepFocus ? { key, pin: true } : null;
		ctx.patchBlock(block.id, { pinned: on ? block.pinned.filter((k) => k !== key) : [...block.pinned, key] });
	}

	let focusAfter = null;

	function renderList() {
		catLabel.clear();
		for (const c of categories()) catLabel.set(c.key, c.label);
		const prevFocus = document.activeElement && scroller.contains(document.activeElement) ? focusInfo(document.activeElement) : null;
		clear(list);
		clear(pinnedHost);
		clear(more);
		const entries = allEntries();
		const byKey = new Map(entries.map((it) => [it.key, it]));
		const pins = block.pinned.map((k) => byKey.get(k)).filter(Boolean).sort((a, b) => a.x - b.x);
		if (pins.length) {
			pinnedHost.append(h('div', { class: 'log-group' }, 'Pinned'));
			const pl = h('div', { class: 'log-list', role: 'list', 'aria-label': 'Pinned entries' });
			for (const it of pins) pl.append(row(it, { pinned: true }));
			pinnedHost.append(pl);
		}
		const shown = entries.filter((it) => passes(it));
		if (!entries.length) {
			list.append(h('p', { class: 'log-empty' }, ctx.visibleRuns().length ? 'No log for these runs.' : 'No runs shown.'));
		} else if (!shown.length) {
			list.append(h('p', { class: 'log-empty' }, 'Nothing matches. ',
				h('button', { type: 'button', class: 'link', onclick: clearFilters }, 'Show everything')));
		} else {
			for (const it of shown.slice(0, cap)) list.append(row(it));
			if (shown.length > cap) {
				more.append(h('button', { type: 'button', class: 'btn btn-sm', onclick: () => { cap += CAP; renderList(); } },
					`Show more (${shown.length - cap} left)`));
			}
		}
		allHead.hidden = !pins.length;
		const want = focusAfter || prevFocus;
		focusAfter = null;
		initRoving(want);
	}

	function clearFilters() {
		q = '';
		search.value = '';
		ctx.patchBlock(block.id, { cats: [], q: '' });
	}

	// ----- keyboard: one tab stop for the list; Up/Down move, Right/Left to the pin, P pins -----

	function buttons() {
		return [...scroller.querySelectorAll('.le-main')];
	}

	function setRoving(btn) {
		for (const b of scroller.querySelectorAll('.le-main, .le-pin')) b.tabIndex = -1;
		btn.tabIndex = 0;
	}

	function focusInfo(n) {
		const r = n.closest('.le');
		return r ? { key: r.dataset.key, pinned: r.dataset.pinned === '1', pin: n.classList.contains('le-pin') } : null;
	}

	function initRoving(want) {
		const all = buttons();
		if (!all.length) return;
		let target = null;
		if (want) {
			const rowEl = [...scroller.querySelectorAll('.le')].find((r) => r.dataset.key === want.key && (want.pinned === undefined || (r.dataset.pinned === '1') === !!want.pinned))
				|| [...scroller.querySelectorAll('.le')].find((r) => r.dataset.key === want.key);
			if (rowEl) target = rowEl.querySelector(want.pin ? '.le-pin' : '.le-main');
		}
		setRoving(target || all[0]);
		if (target) target.focus({ preventScroll: false });
	}

	scroller.addEventListener('keydown', (e) => {
		const t = e.target;
		if (!t.classList || !(t.classList.contains('le-main') || t.classList.contains('le-pin'))) return;
		const all = buttons();
		const rowEl = t.closest('.le');
		const main = rowEl.querySelector('.le-main');
		const i = all.indexOf(main);
		let next = null;
		if (e.key === 'ArrowDown') next = all[Math.min(all.length - 1, i + 1)];
		else if (e.key === 'ArrowUp') next = all[Math.max(0, i - 1)];
		else if (e.key === 'Home') next = all[0];
		else if (e.key === 'End') next = all[all.length - 1];
		else if (e.key === 'PageDown') next = all[Math.min(all.length - 1, i + 10)];
		else if (e.key === 'PageUp') next = all[Math.max(0, i - 10)];
		else if (e.key === 'ArrowRight' && t === main) next = rowEl.querySelector('.le-pin');
		else if (e.key === 'ArrowLeft' && t !== main) next = main;
		else if ((e.key === 'p' || e.key === 'P') && !e.ctrlKey && !e.metaKey && !e.altKey) {
			e.preventDefault();
			togglePin(rowEl.dataset.key);
			return;
		}
		if (!next) return;
		e.preventDefault();
		setRoving(next);
		next.focus();
	});

	// ----- 'log:focus' from an event marker -----

	function focusEntry({ runId, entry }) {
		if (!isFirst() || !entry) return;
		const key = keyOf(runId, entry);
		let it = allEntries().find((x) => x.key === key);
		if (!it) return;
		if (!passes(it)) {
			// Hidden by the search or the debug toggle: clear the search so it can be shown.
			if (q) {
				q = '';
				search.value = '';
				ctx.patchBlock(block.id, { q: '' });
			}
		}
		const shown = allEntries().filter((x) => passes(x));
		const idx = shown.findIndex((x) => x.key === key);
		if (idx >= cap) cap = Math.ceil((idx + 1) / CAP) * CAP;
		activeKey = key;
		renderList();
		const rowEl = list.querySelector(`.le[data-key="${CSS.escape(key)}"]`) || scroller.querySelector(`.le[data-key="${CSS.escape(key)}"]`);
		if (!rowEl) return;
		scrollToRow(rowEl);
		rowEl.classList.remove('is-flash');
		void rowEl.offsetWidth;
		rowEl.classList.add('is-flash');
		setRoving(rowEl.querySelector('.le-main'));
		ctx.announce(`Log: ${String(entry.msg || '').slice(0, 160)}`);
	}

	function scrollToRow(rowEl) {
		const smooth = reducedMotion() ? 'auto' : 'smooth';
		// Bring the block into the page view, then the row into the list's own scroll area.
		const br = el.getBoundingClientRect();
		if (br.top > window.innerHeight - 120 || br.bottom < 80) el.scrollIntoView({ block: 'start', behavior: smooth });
		const sr = scroller.getBoundingClientRect();
		const rr = rowEl.getBoundingClientRect();
		scroller.scrollTo({ top: scroller.scrollTop + (rr.top - sr.top) - sr.height / 2 + rr.height / 2, behavior: smooth });
	}

	// ----- render -----

	let sig = '';
	function render(force = false) {
		if (document.activeElement !== search && block.q !== q.trim()) {
			q = block.q;
			search.value = q;
		}
		// The local search text (not the stored one) so committing a typed search does not repaint the list.
		const s = JSON.stringify([block.cats, block.levels, block.pinned, q.trim(), ctx.report().align,
			ctx.visibleRuns().map((r) => [r.ref.id, r.offsetS, r.ref.colour, ctx.nameOf(r.ref.id)])]);
		if (!force && s === sig) return;
		sig = s;
		head.setTitle(block.title, 'Log');
		renderChips();
		renderList();
		syncLane();
	}

	ctx.on('report', ({ report }) => {
		block = report.blocks.find((b) => b.id === block.id) || block;
		render();
		syncLane();
	});
	ctx.on('runs', () => render());
	ctx.on('log:focus', focusEntry);
	ctx.on('cursor', ({ origin }) => {
		if (origin === 'log' || !activeKey) return;
		activeKey = null;
		for (const n of scroller.querySelectorAll('.le.is-active')) n.classList.remove('is-active');
	});
	render(true);

	return {
		el,
		update(b) {
			block = b;
			render();
		},
		destroy() {
			clearTimeout(searchTimer);
			const left = ctx.report().blocks.filter((b) => b.type === 'log' && b.id !== block.id);
			if (!left.length) ctx.setEventCats(null);
		},
		menuItems() {
			return [
				{ label: showDebug() ? 'Hide debug messages' : 'Show debug messages', onSelect: () => ctx.patchBlock(block.id, { levels: showDebug() ? block.levels.filter((l) => l !== 'debug') : [...block.levels, 'debug'] }) },
				...(block.pinned.length ? [{ label: 'Unpin all', onSelect: () => ctx.patchBlock(block.id, { pinned: [] }) }] : []),
			];
		},
		focus() {
			search.focus();
		},
	};
}
