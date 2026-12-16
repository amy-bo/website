// Shared UI widgets for the Lab: a DOM helper, icons, popover, menu, segmented control, dialog, toast.
// Everything is built with DOM calls; data-derived text only ever goes into text nodes or attributes.

/** Make an element: h('button', { class: 'x', onclick, 'aria-label': 'y' }, child, 'text', [more]). */
export function h(tag, props, ...kids) {
	const svg = tag.startsWith('svg:');
	const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag.slice(4)) : document.createElement(tag);
	if (props) {
		for (const [k, v] of Object.entries(props)) {
			if (v === null || v === undefined || v === false) continue;
			if (k === 'class') el.setAttribute('class', v);
			else if (k === 'style' && typeof v === 'object') {
				for (const [sk, sv] of Object.entries(v)) {
					if (sk.startsWith('--')) el.style.setProperty(sk, sv);
					else el.style[sk] = sv;
				}
			}
			else if (k === 'dataset') Object.assign(el.dataset, v);
			else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
			else if (k === 'text') el.textContent = v;
			else if (k in el && !svg && typeof v !== 'string') el[k] = v;
			else el.setAttribute(k, v === true ? '' : String(v));
		}
	}
	append(el, kids);
	return el;
}

function append(el, kids) {
	for (const k of kids) {
		if (k === null || k === undefined || k === false) continue;
		if (Array.isArray(k)) append(el, k);
		else el.append(k instanceof Node ? k : document.createTextNode(String(k)));
	}
}

/** Remove every child of an element. */
export function clear(el) {
	while (el.firstChild) el.firstChild.remove();
	return el;
}

// The last input: after a mouse or touch action, focus moved by script carries no ring (it is for keyboard users).
let lastInput = 'key';
if (typeof document !== 'undefined') {
	document.addEventListener('pointerdown', () => { lastInput = 'pointer'; }, true);
	document.addEventListener('keydown', () => {
		lastInput = 'key';
		const q = document.querySelector('.focus-quiet');
		if (q) q.classList.remove('focus-quiet');
	}, true);
}

/**
 * Keep focus off <body> across a rebuild. keys are tried in order: an element, a CSS selector, or a function returning
 * an element. Returns restore(): when focus has been lost (on <body> or a removed element) it focuses the first key
 * that resolves to a connected, enabled element; it tries again for a few frames while a rebuild settles. A restore
 * that finds focus somewhere real does nothing, so it never steals focus the person moved on purpose.
 */
export function keepFocus(...keys) {
	const lost = () => {
		const a = document.activeElement;
		return !a || a === document.body || !a.isConnected;
	};
	const tryNow = () => {
		if (!lost()) return true;
		for (const k of keys) {
			let el = null;
			try {
				el = typeof k === 'function' ? k() : typeof k === 'string' ? document.querySelector(k) : k;
			} catch {
				el = null;
			}
			if (!el || !el.isConnected || el.disabled || el.closest('[hidden]')) continue;
			el.focus({ preventScroll: false });
			if (document.activeElement === el) {
				if (lastInput === 'pointer') {
					el.classList.add('focus-quiet');
					el.addEventListener('blur', () => el.classList.remove('focus-quiet'), { once: true });
				}
				return true;
			}
		}
		return false;
	};
	return function restore() {
		let n = 0;
		const again = () => {
			if (tryNow() || ++n > 4) return;
			requestAnimationFrame(again);
		};
		again();
	};
}

/** Tab and Shift+Tab stay inside `el` (a non-modal panel that behaves like a dialog). */
export function trapTab(el) {
	el.addEventListener('keydown', (e) => {
		if (e.key !== 'Tab') return;
		const all = [...el.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')]
			.filter((n) => n.tabIndex >= 0 && !n.disabled && n.getClientRects().length);
		if (!all.length) return;
		const first = all[0];
		const last = all[all.length - 1];
		if (e.shiftKey && (document.activeElement === first || !el.contains(document.activeElement))) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && document.activeElement === last) {
			e.preventDefault();
			first.focus();
		}
	});
}

// Icon paths (24 x 24 viewBox, stroked). Constant strings only.
const ICONS = {
	undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
	redo: 'm15 14 5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
	plus: 'M12 5v14M5 12h14',
	more: 'M5 12h.01M12 12h.01M19 12h.01',
	close: 'M6 6l12 12M18 6 6 18',
	sun: 'M12 4V2M12 22v-2M4 12H2M22 12h-2M5.6 5.6 4.2 4.2M19.8 19.8l-1.4-1.4M5.6 18.4l-1.4 1.4M19.8 4.2l-1.4 1.4M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
	moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z',
	auto: 'M12 3a9 9 0 1 0 0 18V3z M12 3a9 9 0 0 1 0 18',
	share: 'M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M16 6l-4-4-4 4M12 2v13',
	save: 'M5 3h11l3 3v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V3zM8 3v5h7M8 21v-7h8v7',
	up: 'M12 19V5M5 12l7-7 7 7',
	down: 'M12 5v14M19 12l-7 7-7-7',
	copy: 'M9 9h10v10H9zM5 15V5h10',
	trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
	chart: 'M4 4v16h16M7 15l4-5 3 3 5-6',
	numbers: 'M5 9h14M5 15h14M10 4 8 20M16 4l-2 16',
	log: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
	media: 'M4 5h16v14H4zM4 15l4-4 4 4 3-3 5 5M15 9h.01',
	note: 'M5 4h14v16H5zM8 9h8M8 13h8M8 17h5',
	search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
	reset: 'M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4',
	minus: 'M5 12h14',
	table: 'M4 5h16v14H4zM4 10h16M4 15h16M10 5v14',
	download: 'M12 4v12M7 11l5 5 5-5M5 20h14',
	warn: 'M12 9v4M12 17h.01M10.3 4.3 2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z',
	check: 'M5 12l5 5 9-10',
	pull: 'M12 4v11M7 10l5 5 5-5M5 20h14',
	handover: 'M4 12h12M12 7l5 5-5 5M20 5v14',
	lock: 'M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5z',
	unlock: 'M7 11V8a5 5 0 0 1 9.6-2M5 11h14v10H5z',
	section: 'M4 5h16v4H4zM4 13h16M4 17h10M7 7h.01',
	link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
	cube: 'M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12 4 7.5',
	video: 'M4 6h11v12H4zM15 10l5-3v10l-5-3',
	plusSq: 'M4 4h16v16H4zM12 8v8M8 12h8',
	chevron: 'M9 6l6 6-6 6',
	user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
	shade: 'M4 4h16v16H4zM4 14l10-10M4 20 20 4M10 20l10-10',
	fork: 'M6 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM12 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 7v1a4 4 0 0 0 4 4h4a4 4 0 0 0 4-4V7M12 12v5',
};

/** An inline SVG icon (decorative: aria-hidden). */
export function icon(name, size = 18) {
	const svg = h('svg:svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', focusable: 'false', class: 'icon' });
	const d = ICONS[name] || ICONS.more;
	svg.append(h('svg:path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': name === 'more' ? 3 : 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
	return svg;
}

/** An icon button with an accessible name and title; `label: true` also shows the text. */
export function iconButton(name, text, onclick, { label = false, cls = '' } = {}) {
	return h('button', { type: 'button', class: `ib ${label ? 'ib-label' : ''} ${cls}`, 'aria-label': label ? null : text, title: text, onclick },
		icon(name), label ? h('span', null, text) : null);
}

// ---------- popover ----------

let openPop = null;

/** Close whichever popover or menu is open. */
export function closePopover(refocus = true) {
	if (openPop) openPop.close(refocus);
}

/**
 * Show a floating panel anchored to `anchor` (an element or { x, y } in client px). Closes on outside click, Escape
 * or another popover; focus returns to the anchor, or to opts.back() when the anchor was rebuilt meanwhile.
 * opts.trap: Tab stays inside the panel. Returns { el, close }.
 */
export function popover(anchor, content, { label = '', cls = '', onClose, focus = true, role = 'dialog', back: backFn = null, trap = false } = {}) {
	closePopover();
	const el = h('div', { class: `pop ${cls}`, role, 'aria-label': label || null, tabindex: '-1' }, content);
	(document.querySelector('main') || document.body).append(el);
	const back = anchor instanceof Element ? anchor : document.activeElement;
	const place = () => {
		const r = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
		const w = el.offsetWidth;
		const ht = el.offsetHeight;
		const vw = document.documentElement.clientWidth;
		const vh = window.innerHeight;
		let x = Math.min(Math.max(8, r.left), vw - w - 8);
		let y = r.bottom + 6;
		if (y + ht > vh - 8 && r.top - ht - 6 > 8) y = r.top - ht - 6;
		el.style.left = `${Math.max(8, x) + window.scrollX}px`;
		el.style.top = `${Math.max(8, y) + window.scrollY}px`;
	};
	place();
	const onDown = (e) => {
		if (!el.contains(e.target) && !(anchor instanceof Element && anchor.contains(e.target))) api.close(false);
	};
	const onKey = (e) => {
		if (e.key === 'Escape') {
			e.stopPropagation();
			api.close(true);
		}
	};
	const api = {
		el,
		place,
		close(refocus = true) {
			if (openPop !== api) return;
			openPop = null;
			document.removeEventListener('pointerdown', onDown, true);
			el.removeEventListener('keydown', onKey);
			el.remove();
			if (refocus) keepFocus(back, ...(backFn ? [backFn] : []))();
			if (onClose) onClose();
		},
	};
	openPop = api;
	setTimeout(() => document.addEventListener('pointerdown', onDown, true), 0);
	el.addEventListener('keydown', onKey);
	if (trap) trapTab(el);
	if (focus) {
		const first = el.querySelector('input, button, [tabindex="0"], select, textarea');
		(first || el).focus();
	}
	return api;
}

// ---------- menu ----------

/**
 * A menu in a popover. items: { label, onSelect, checked?, radio?, disabled?, icon? } | { group: 'Title', items: [...] }
 * | 'sep'. Arrow keys move, Enter/Space select, Escape closes.
 */
export function menu(anchor, items, { label = 'Menu' } = {}) {
	const list = h('div', { class: 'menu', role: 'menu', 'aria-label': label });
	const all = [];
	const addItem = (parent, it) => {
		const role = it.radio ? 'menuitemradio' : typeof it.checked === 'boolean' ? 'menuitemcheckbox' : 'menuitem';
		const b = h('button', {
			type: 'button', class: 'mi', role, tabindex: '-1',
			'aria-checked': role === 'menuitem' ? null : String(!!it.checked),
			'aria-disabled': it.disabled ? 'true' : null,
		},
		h('span', { class: 'mi-mark', 'aria-hidden': 'true' }, role === 'menuitem' ? (it.icon ? icon(it.icon, 16) : null) : (it.checked ? icon('check', 16) : null)),
		h('span', { class: 'mi-text' }, it.label));
		b.addEventListener('click', () => {
			if (it.disabled) return;
			pop.close(!it.keepFocus);
			it.onSelect && it.onSelect();
		});
		parent.append(b);
		all.push(b);
	};
	for (const it of items) {
		if (it === 'sep') list.append(h('div', { class: 'mi-sep', role: 'separator' }));
		else if (it.group) {
			const g = h('div', { role: 'group', class: 'mi-group', 'aria-label': it.group }, h('div', { class: 'mi-head', 'aria-hidden': 'true' }, it.group));
			for (const sub of it.items) addItem(g, sub);
			list.append(g);
		} else addItem(list, it);
	}
	const pop = popover(anchor, list, { cls: 'pop-menu', role: 'presentation', focus: false });
	let at = 0;
	const move = (i) => {
		at = (i + all.length) % all.length;
		all.forEach((b, j) => { b.tabIndex = j === at ? 0 : -1; });
		all[at].focus();
	};
	list.addEventListener('keydown', (e) => {
		if (e.key === 'ArrowDown') { e.preventDefault(); move(at + 1); }
		else if (e.key === 'ArrowUp') { e.preventDefault(); move(at - 1); }
		else if (e.key === 'Home') { e.preventDefault(); move(0); }
		else if (e.key === 'End') { e.preventDefault(); move(all.length - 1); }
		else if (e.key === 'Tab') pop.close(true);
	});
	all.forEach((b, i) => b.addEventListener('focus', () => { at = i; }));
	if (anchor instanceof Element) anchor.setAttribute('aria-expanded', 'true');
	const prevClose = pop.close;
	pop.close = (r) => {
		if (anchor instanceof Element) anchor.setAttribute('aria-expanded', 'false');
		prevClose(r);
	};
	if (all.length) move(0);
	return pop;
}

// ---------- segmented control ----------

/** A radio group drawn as segments. options: [{ value, label }]. Returns { el, set(value) }. */
export function segmented(options, value, onChange, { label = '', cls = '' } = {}) {
	const el = h('div', { class: `seg ${cls}`, role: 'radiogroup', 'aria-label': label });
	const btns = options.map((o) => h('button', {
		type: 'button', role: 'radio', class: 'seg-b', dataset: { value: o.value }, title: o.title || null,
		onclick: () => pick(o.value, true),
	}, o.icon ? icon(o.icon, 16) : null, o.label));
	el.append(...btns);
	const set = (v) => {
		value = v;
		for (const b of btns) {
			const on = b.dataset.value === String(v);
			b.setAttribute('aria-checked', String(on));
			b.tabIndex = on ? 0 : -1;
		}
		if (!btns.some((b) => b.tabIndex === 0) && btns[0]) btns[0].tabIndex = 0;
	};
	const pick = (v, fire) => {
		if (String(v) === String(value)) return;
		set(v);
		if (fire) onChange(options.find((o) => String(o.value) === String(v)).value);
	};
	el.addEventListener('keydown', (e) => {
		const i = btns.indexOf(document.activeElement);
		if (i < 0) return;
		let j = -1;
		if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % btns.length;
		if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + btns.length) % btns.length;
		if (j < 0) return;
		e.preventDefault();
		btns[j].focus();
		pick(btns[j].dataset.value, true);
	});
	set(value);
	return { el, set };
}

// ---------- dialog ----------

/** A modal dialog (native <dialog>): focus is trapped by the browser and returned on close. Returns { el, body, close }. */
export function dialog(title, body, { cls = '', onClose, wide = false } = {}) {
	const back = document.activeElement;
	const head = h('div', { class: 'dlg-head' },
		h('h2', { class: 'dlg-title', id: 'dlg-t' + Math.random().toString(36).slice(2, 8) }, title),
		iconButton('close', 'Close', () => api.close()));
	const el = h('dialog', { class: `dlg ${wide ? 'dlg-wide' : ''} ${cls}`, 'aria-labelledby': head.firstChild.id }, head, body);
	document.body.append(el);
	el.addEventListener('close', () => {
		el.remove();
		if (back && back.isConnected) back.focus();
		if (onClose) onClose();
	});
	el.addEventListener('click', (e) => {
		if (e.target === el) api.close();
	});
	el.showModal();
	const api = { el, body, close: () => el.open && el.close() };
	return api;
}

// ---------- toast ----------

let toastHost = null;
const live = []; // { el, undo, done }

// Above the sticky foot (timeline, readout); flipped under the top bar when it would cover the block that just
// changed (opts.avoid), the focused element, or the block holding focus.
function placeToasts(avoid) {
	if (!toastHost || !toastHost.isConnected) return;
	const inDialog = toastHost.parentElement !== document.body;
	toastHost.classList.remove('is-top');
	toastHost.style.bottom = '';
	if (inDialog || !toastHost.childElementCount) return;
	const foot = document.querySelector('.foot');
	const fh = foot && !foot.hidden ? foot.getBoundingClientRect().height : 0;
	toastHost.style.bottom = `${Math.round(fh + 12)}px`;
	const a = document.activeElement;
	const focused = a && a !== document.body && !toastHost.contains(a) ? a : null;
	const targets = [avoid && avoid.isConnected ? avoid : null, focused, focused && focused.closest ? focused.closest('.block') : null].filter(Boolean);
	const hits = () => {
		const t = toastHost.getBoundingClientRect();
		return targets.filter((el) => {
			const r = el.getBoundingClientRect();
			return t.height && r.bottom > t.top && r.top < t.bottom && r.right > t.left && r.left < t.right;
		}).length;
	};
	const below = hits();
	if (!below) return;
	toastHost.classList.add('is-top');
	// Neither place is clear: keep whichever covers less (the focused element counts most).
	if (hits() > below) toastHost.classList.remove('is-top');
}

let toastKeys = false;
// The element focused before focus went into the toasts: focus goes back there when a toast goes.
let beforeToast = null;

function wireToastKeys() {
	if (toastKeys) return;
	toastKeys = true;
	// F6 moves focus to the newest toast (and back again).
	document.addEventListener('keydown', (e) => {
		if (e.key !== 'F6' || e.ctrlKey || e.metaKey || e.altKey) return;
		const newest = live.length ? live[live.length - 1].el : null;
		if (!newest) return;
		e.preventDefault();
		if (newest.contains(document.activeElement)) {
			if (beforeToast && beforeToast.isConnected) beforeToast.focus();
			return;
		}
		const b = newest.querySelector('button');
		if (b) b.focus();
	});
	document.addEventListener('focusin', (e) => {
		if (toastHost && toastHost.contains(e.target)) return;
		beforeToast = e.target;
		if (live.length) placeToasts();
	});
}

/**
 * A short message at the bottom of the page with optional action buttons; read out politely. One at a time: a new
 * toast replaces the shown one, unless that one offers Undo (then at most two stay). opts.avoid: an element the
 * toast must not cover (the block that just changed). A toast with actions stays at least 20 s and never goes while
 * the pointer is over it or focus is inside it; F6 moves focus to the newest toast.
 */
export function toast(text, { actions = [], ms = 6000, avoid = null } = {}) {
	if (!toastHost || !toastHost.isConnected) {
		toastHost = toastHost || h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
		document.body.append(toastHost);
	}
	wireToastKeys();
	if (actions.length) ms = Math.max(ms, 20000);
	const undo = actions.some((a) => /^undo\b/i.test(a.label));
	// Older toasts without Undo go; of those with Undo only the newest stays beside the new one.
	const keep = live.filter((x) => x.undo).slice(-1);
	for (const x of live.slice()) if (!keep.includes(x)) x.done();
	const t = h('div', { class: 'toast' }, h('span', { class: 'toast-t' }, text),
		actions.map((a) => h('button', { type: 'button', class: 'link', 'aria-keyshortcuts': 'F6', onclick: () => { done(); a.onClick(); } }, a.label)),
		iconButton('close', 'Dismiss', () => done(), { cls: 'ib-sm' }));
	toastHost.append(t);
	const rec = { el: t, undo, done };
	live.push(rec);
	placeToasts(avoid);
	let timer = 0;
	let over = false;
	const held = () => over || t.contains(document.activeElement);
	const arm = (wait) => {
		clearTimeout(timer);
		timer = setTimeout(() => { if (!held()) done(); }, wait);
	};
	arm(ms);
	t.addEventListener('pointerenter', () => { over = true; clearTimeout(timer); });
	t.addEventListener('pointerleave', () => { over = false; if (!held()) arm(Math.max(ms / 2, 3000)); });
	t.addEventListener('focusin', () => clearTimeout(timer));
	t.addEventListener('focusout', (e) => { if (!t.contains(e.relatedTarget) && !over) arm(Math.max(ms / 2, 3000)); });
	function done() {
		clearTimeout(timer);
		const had = t.contains(document.activeElement);
		t.remove();
		const i = live.indexOf(rec);
		if (i >= 0) live.splice(i, 1);
		// Focus was in the toast: back to where it was before, else into the report.
		if (had) keepFocus(beforeToast, '#main .block .chart', '#main')();
	}
	return { close: done, el: t };
}

/** An editable inline text (contenteditable plaintext) that calls onCommit(text) on Enter or blur; Escape reverts. */
export function editableText(tag, value, placeholder, onCommit, { label = '', cls = '' } = {}) {
	const span = h('span', { class: `edit ${cls}`, contenteditable: 'plaintext-only', role: 'textbox', 'aria-label': label, spellcheck: 'false', dataset: { placeholder } });
	if (span.contentEditable !== 'plaintext-only') span.contentEditable = 'true';
	const el = h(tag, { class: 'edit-wrap' }, span);
	let current = value || '';
	const show = () => {
		span.textContent = current || placeholder;
		span.classList.toggle('is-empty', !current);
	};
	span.addEventListener('focus', () => {
		if (!current) span.textContent = '';
		span.classList.remove('is-empty');
		const r = document.createRange();
		r.selectNodeContents(span);
		const s = getSelection();
		s.removeAllRanges();
		s.addRange(r);
	});
	span.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); span.blur(); }
		if (e.key === 'Escape') { span.textContent = current; span.blur(); }
		e.stopPropagation();
	});
	span.addEventListener('blur', () => {
		const t = span.textContent.replace(/\s+/g, ' ').trim();
		if (t !== current && !(t === placeholder && !current)) {
			current = t;
			onCommit(t);
		}
		show();
	});
	show();
	return {
		el,
		set(v, ph) {
			if (ph !== undefined) { placeholder = ph; span.dataset.placeholder = ph; }
			if (document.activeElement === span) return;
			current = v || '';
			show();
		},
	};
}

/** Trigger a browser download of a Blob. */
export function download(blob, name) {
	const a = h('a', { href: URL.createObjectURL(blob), download: name });
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/** True on narrow screens (phone layout). */
export function isPhone() {
	return window.matchMedia('(max-width: 699px)').matches;
}

/** True when the person asked for less motion. */
export function reducedMotion() {
	return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
