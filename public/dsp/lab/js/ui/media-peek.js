// Media peek: a small card (bottom right above the timeline on desktop, a strip above the timeline on phones) that
// shows the photo at the chart cursor (the latest at or before it, within 2 % of the visible span, at least a
// minute) or the frame of a video whose span holds the cursor. Pin, hide, enlarge. Never takes focus; moves aside
// when the pointer comes near so it never covers the chart tooltip.

import { effectiveMs, videoSeekS } from '../core/media-time.js';
import { h, isPhone } from './widgets.js';
import { mbutton, micon, pickAt, thumbSrc, kindWord, describe, clipLength, reportMedia, mediaX } from './media-add.js';

const HIDDEN_KEY = 'dsp-lab:peek-hidden';
const SEEK_MS = 125;

/** Wire this slice into the page. */
export function install(ctx) {
	let hiddenByUser = readHidden();
	let pinned = null; // media id
	let forced = null; // { id, x? } from a lane hover or a drag
	let viewerOpen = false;
	let cur = null; // { m, ms }

	const img = h('img', { class: 'mp-img', alt: '', decoding: 'async', hidden: true });
	const vid = h('video', { class: 'mp-video', muted: true, preload: 'metadata', playsinline: true, disablepictureinpicture: true, 'aria-hidden': 'true', tabindex: '-1', hidden: true });
	vid.muted = true;
	const ph = h('span', { class: 'mp-ph', hidden: true }, micon('photo', 28));
	const badge = h('span', { class: 'mp-badge', hidden: true });
	const stage = h('button', { type: 'button', class: 'mp-stage', 'aria-label': 'Enlarge', title: 'Enlarge', onclick: () => cur && ctx.openMedia(cur.m.id) }, img, vid, ph, badge);
	const dot = h('span', { class: 'dot' });
	const name = h('span', { class: 'mp-name' });
	const when = h('span', { class: 'mp-when' });
	const pinB = mbutton('pin', 'Pin this one', () => togglePin(), { cls: 'ib-sm mp-pin' });
	pinB.setAttribute('aria-pressed', 'false');
	const bigB = mbutton('expand', 'Enlarge', () => cur && ctx.openMedia(cur.m.id), { cls: 'ib-sm' });
	const hideB = mbutton('hide', 'Hide the preview', () => setHidden(true), { cls: 'ib-sm' });
	const card = h('aside', { class: 'mp', 'aria-label': 'Photo at the cursor', hidden: true },
		stage,
		h('div', { class: 'mp-info' },
			h('div', { class: 'mp-line' }, dot, name),
			when,
			h('div', { class: 'mp-tools' }, pinB, bigB, hideB)));
	const pill = h('button', { type: 'button', class: 'mp-pill', hidden: true, 'aria-label': 'Show the photo preview', title: 'Show the photo preview', onclick: () => setHidden(false) }, micon('photo', 18));
	// Nothing at or before the cursor: a link to the nearest item close by (within 5 % of the visible span).
	const nearB = h('button', { type: 'button', class: 'link mp-near-b', onclick: () => goNear() });
	const nearCard = h('aside', { class: 'mp-nc', 'aria-label': 'Nearest photo or video', hidden: true },
		micon('photo', 16), nearB);
	let near = null; // { m, x }
	let nearHold = 0;
	let overNear = false;
	nearCard.addEventListener('pointerenter', () => { overNear = true; clearTimeout(nearHold); });
	nearCard.addEventListener('pointerleave', () => { overNear = false; schedule(); });
	nearCard.addEventListener('focusout', () => setTimeout(() => { if (!nearCard.contains(document.activeElement)) schedule(); }, 0));
	document.body.append(card, pill, nearCard);

	function findNear(x) {
		const [a, b] = ctx.view();
		const lim = (b - a) * 0.05;
		let best = null;
		for (const r of ctx.visibleRuns()) {
			for (const m of ctx.media()) {
				if (m.runId !== r.ref.id) continue;
				const mx = mediaX(ctx, m);
				if (mx === null) continue;
				const d = Math.abs(mx - x);
				if (d <= lim && (!best || d < best.d)) best = { m, x: mx, d };
			}
		}
		return best;
	}

	function goNear() {
		if (!near) return;
		const [a, b] = ctx.view();
		if (near.x < a || near.x > b) ctx.setRange([near.x - (b - a) / 2, near.x + (b - a) / 2]);
		const target = near;
		near = null;
		hideNear(true);
		ctx.setCursor(target.x + (target.m.kind === 'video' ? 0.5 : 0), 'media-peek');
	}

	function showNear(n) {
		near = n;
		clearTimeout(nearHold);
		nearB.textContent = `Nearest: ${kindWord(n.m).toLowerCase()} at ${ctx.fmt.x(n.x)}`;
		nearB.title = 'Move the cursor there';
		const fh = (document.querySelector('.foot') || {}).offsetHeight || 0;
		nearCard.style.bottom = `${Math.round(fh + (isPhone() ? 0 : 12))}px`;
		nearCard.classList.toggle('is-left', card.classList.contains('is-left'));
		nearCard.hidden = false;
	}

	function hideNear(now = false) {
		if (nearCard.hidden) return;
		if (!now && (overNear || nearCard.contains(document.activeElement))) return;
		// The pointer leaves the chart on its way to the link: keep it a moment.
		clearTimeout(nearHold);
		if (now) nearCard.hidden = true;
		else nearHold = setTimeout(() => { if (!overNear && !nearCard.contains(document.activeElement)) nearCard.hidden = true; }, 1800);
	}

	function readHidden() {
		try {
			return localStorage.getItem(HIDDEN_KEY) === '1';
		} catch {
			return false;
		}
	}

	function setHidden(v) {
		hiddenByUser = v;
		try {
			localStorage.setItem(HIDDEN_KEY, v ? '1' : '0');
		} catch {
			// Session only.
		}
		const restore = v ? pill : null;
		render();
		if (restore && card.contains(document.activeElement)) pill.focus();
		else if (!v && document.activeElement === pill) (stage.hidden ? document.body : stage).focus({ preventScroll: true });
	}

	function togglePin() {
		pinned = pinned ? null : cur ? cur.m.id : null;
		render();
	}

	// ----- placing the card -----
	function placeBottom() {
		const foot = document.querySelector('.foot');
		const fh = foot && !foot.hidden ? foot.getBoundingClientRect().height : 0;
		const gap = isPhone() ? 0 : 12;
		card.style.bottom = `${Math.round(fh + gap)}px`;
		pill.style.bottom = `${Math.round(fh + 12)}px`;
	}

	// Move to the other side when the pointer (and the chart tooltip beside it) comes near.
	let ptrRaf = 0;
	let ptr = null;
	document.addEventListener('pointermove', (e) => {
		if (e.pointerType === 'touch') return;
		ptr = { x: e.clientX, y: e.clientY };
		if (ptrRaf || card.hidden || isPhone()) return;
		ptrRaf = requestAnimationFrame(() => {
			ptrRaf = 0;
			dodge();
		});
	}, { passive: true });

	function dodge() {
		if (!ptr || card.hidden || isPhone()) return;
		if (card.contains(document.elementFromPoint(ptr.x, ptr.y))) return;
		const r = card.getBoundingClientRect();
		const near = ptr.y > r.top - 160 && ptr.y < r.bottom + 8 && ptr.x > r.left - 300 && ptr.x < r.right + 300;
		if (!near) return;
		const leftSide = card.classList.contains('is-left');
		const ptrRight = ptr.x > window.innerWidth / 2;
		if (ptrRight && !leftSide) card.classList.add('is-left');
		else if (!ptrRight && leftSide) card.classList.remove('is-left');
	}

	// ----- video frames -----
	let seekTimer = 0;
	let lastSeekAt = 0;
	let wantSeek = null;
	function seekTo(s) {
		wantSeek = s;
		const now = performance.now();
		const go = (precise) => {
			seekTimer = 0;
			lastSeekAt = performance.now();
			if (wantSeek === null || !Number.isFinite(wantSeek)) return;
			const t = Math.max(0, Math.min(wantSeek, (vid.duration || wantSeek) - 0.05));
			if (!precise && typeof vid.fastSeek === 'function') vid.fastSeek(t);
			else vid.currentTime = t;
		};
		if (now - lastSeekAt >= SEEK_MS) go(false);
		clearTimeout(seekTimer);
		seekTimer = setTimeout(() => go(true), SEEK_MS);
	}

	function show(m, ms) {
		const video = m.kind === 'video';
		const url = (() => {
			try {
				return ctx.store.mediaUrl(m);
			} catch {
				return '';
			}
		})();
		const t = thumbSrc(ctx, m);
		let inClip = video ? videoSeekS(m, ms) : null;
		if (video && url) {
			img.hidden = true;
			if (vid.dataset.id !== m.id) {
				vid.dataset.id = m.id;
				vid.poster = t || '';
				vid.src = url;
			}
			vid.hidden = false;
			ph.hidden = true;
			seekTo(inClip ?? 0);
		} else {
			if (!vid.paused) vid.pause();
			vid.hidden = true;
			const src = video ? t : (url || t);
			if (src) {
				if (img.dataset.id !== m.id) {
					img.dataset.id = m.id;
					// Show the thumbnail at once, the full picture when it has loaded.
					img.src = t || src;
					if (src !== img.src && url) {
						const full = new Image();
						full.onload = () => { if (img.dataset.id === m.id) img.src = url; };
						full.src = url;
					}
				}
				img.hidden = false;
				ph.hidden = true;
			} else {
				img.hidden = true;
				ph.hidden = false;
			}
		}
		dot.style.background = ctx.colourVar(m.runId);
		name.textContent = m.caption || ctx.nameOf(m.runId);
		const d = ms - effectiveMs(m);
		if (video && inClip !== null) when.textContent = `${kindWord(m)} · ${clipLength(inClip)} of ${clipLength(m.durS)}`;
		else when.textContent = `${kindWord(m)} ${age(d)}`;
		badge.hidden = !video;
		badge.textContent = video ? clipLength(m.durS) : '';
		stage.setAttribute('aria-label', `Enlarge: ${describe(ctx, m)}`);
		stage.title = 'Enlarge';
		card.setAttribute('aria-label', `Preview: ${describe(ctx, m)}`);
	}

	function render() {
		placeBottom();
		const any = reportMedia(ctx, { visibleOnly: true }).length > 0;
		pill.hidden = !(hiddenByUser && any) || viewerOpen;
		pinB.setAttribute('aria-pressed', String(!!pinned));
		pinB.classList.toggle('is-on', !!pinned);
		pinB.title = pinned ? 'Unpin' : 'Pin this one';
		pinB.setAttribute('aria-label', pinB.title);
		if (hiddenByUser || viewerOpen || !any) {
			hideCard();
			hideNear(true);
			return;
		}
		let pick = null;
		const x = ctx.cursorX();
		const byId = (id) => ctx.media().find((m) => m.id === id) || null;
		// The chart time on the item's own clock; a video shows the frame at the cursor when the cursor is inside it.
		const at = (m, useCursor) => {
			const ms = useCursor ? msAt(m, x) : null;
			return { m, ms: m.kind === 'video' && ms !== null && videoSeekS(m, ms) !== null ? ms : effectiveMs(m) };
		};
		if (pinned && !byId(pinned)) pinned = null;
		if (pinned) pick = at(byId(pinned), true);
		else if (forced && byId(forced.id)) pick = at(byId(forced.id), forced.x === undefined);
		else if (x !== null) pick = pickAt(ctx, x);
		if (!pick) {
			hideCard();
			const n = x !== null && !pinned && !forced ? findNear(x) : null;
			if (n) showNear(n);
			else hideNear(false);
			return;
		}
		hideNear(true);
		cur = pick;
		show(pick.m, pick.ms);
		if (card.hidden) {
			card.hidden = false;
			card.classList.remove('is-in');
			requestAnimationFrame(() => card.classList.add('is-in'));
			document.body.classList.add('has-peek');
		}
		dodge();
	}

	// '· 6 min earlier'; under 45 s it is 'at the cursor'.
	function age(d) {
		if (!Number.isFinite(d) || Math.abs(d) < 45000) return 'at the cursor';
		const s = Math.abs(d) / 1000;
		const t = s < 5400 ? `${Math.round(s / 60)} min` : ctx.fmt.dur(s);
		return `· ${t} ${d > 0 ? 'earlier' : 'later'}`;
	}

	function msAt(m, x) {
		const run = ctx.run(m.runId);
		const off = ctx.offsetS(m.runId);
		return x !== null && run && off !== null && off !== undefined ? run.t0Ms + (x - off) * 1000 : null;
	}

	function hideCard() {
		cur = null;
		if (!card.hidden && card.contains(document.activeElement)) {
			// Keep focus where it is: leave the card shown until focus moves away.
			return;
		}
		card.hidden = true;
		document.body.classList.remove('has-peek');
		if (!vid.paused) vid.pause();
	}

	card.addEventListener('focusout', () => setTimeout(() => { if (!card.contains(document.activeElement)) render(); }, 0));

	let raf = 0;
	const schedule = () => {
		if (raf) return;
		raf = requestAnimationFrame(() => {
			raf = 0;
			render();
		});
	};
	ctx.on('cursor', schedule);
	ctx.on('media:peek', (p) => {
		forced = p && p.id ? p : null;
		schedule();
	});
	ctx.on('media:viewer', ({ open }) => {
		viewerOpen = !!open;
		schedule();
	});
	for (const ev of ['media', 'range', 'report', 'runs', 'hoverRun']) ctx.on(ev, schedule);
	window.addEventListener('resize', schedule);
	const foot = document.querySelector('.foot');
	if (foot && window.ResizeObserver) new ResizeObserver(() => placeBottom()).observe(foot);
	render();
}
