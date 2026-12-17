// Viewer: a dialog (full screen on phones, or docked beside the charts on desktop) with the photo or video large,
// previous/next in time order (arrows, swipe), caption, run, "Taken ... · 1.0 h after start", the Adjust time panel
// (nudges, Set to cursor, Reset, apply to the upload or the run) and Delete with undo. Video playback moves the cursor
// on every chart; while docked, moving the chart cursor seeks the video (or shows the photo at the cursor).

import { effectiveMs, videoSeekS, formatShift } from '../core/media-time.js';
import { h, clear, isPhone, segmented, keepFocus } from './widgets.js';
import {
	mbutton, micon, mediaX, msAtX, thumbSrc, kindWord, describe, sinceStart, sourceWords, clipLength, reportMedia,
	pickAt, changeMedia, shiftItems, deleteMedia, canEdit, notPlaced, clampIntoRun,
} from './media-add.js';
import { valueAt } from './chart.js';
import { metricLabel } from '../core/series.js';

const DOCK_KEY = 'dsp-lab:viewer-docked';
const SPEEDS = [1, 10, 60];
const NUDGES = [[-3600, '−1 h', 'Earlier by an hour'], [-60, '−1 min', 'Earlier by a minute'], [-1, '−1 s', 'Earlier by a second'],
	[1, '+1 s', 'Later by a second'], [60, '+1 min', 'Later by a minute'], [3600, '+1 h', 'Later by an hour']];

/** Wire this slice into the page. */
export function install(ctx) {
	let ui = null; // the open viewer's parts
	let docked = readDocked();
	let rate = 1;

	function readDocked() {
		try {
			return localStorage.getItem(DOCK_KEY) === '1';
		} catch {
			return false;
		}
	}

	const byId = (id) => ctx.media().find((m) => m.id === id) || null;
	// With the 'unplaced' filter the viewer steps through the items whose time matches no run (to move or remove them).
	const list = () => {
		const all = reportMedia(ctx);
		if (!ui || ui.filter !== 'unplaced') return all;
		return all.filter((m) => notPlaced(ctx, m));
	};

	ctx.on('media:open', ({ id, adjust = false, scope = 'one', filter = null } = {}) => {
		if (!byId(id)) return;
		if (ui) {
			ui.adjust = adjust || ui.adjust;
			ui.filter = filter;
			if (adjust) ui.scope = scope;
			show(id);
			return;
		}
		open(id, { adjust, scope, filter });
	});
	ctx.on('media', () => {
		if (!ui) return;
		if (byId(ui.id)) render();
		else {
			const next = ui.after && byId(ui.after) ? ui.after : (list()[0] || {}).id;
			if (next) show(next);
			else close();
		}
	});
	for (const ev of ['runs', 'report', 'range']) ctx.on(ev, () => ui && renderInfo());
	let lastX = null; // the last time pointed at on a chart (the cursor clears when the pointer leaves a chart)
	ctx.on('cursor', ({ x, origin }) => {
		if (x !== null && origin !== 'media') lastX = x;
		if (!ui) return;
		renderCursorBtn();
		if (docked && !isPhone() && origin !== 'media' && x !== null) follow(x);
	});

	// ---------- building ----------

	function open(id, { adjust, scope, filter = null }) {
		const back = document.activeElement;
		const titleId = 'mv-t' + Math.random().toString(36).slice(2, 8);
		const title = h('h2', { class: 'mv-title', id: titleId });
		const dockB = mbutton('dock', 'Dock beside the charts', () => toggleDock(), { cls: 'mv-dock' });
		const closeB = mbutton('close', 'Close', () => close());
		const head = h('div', { class: 'mv-head' }, title, h('span', { class: 'grow' }), dockB, closeB);

		const holder = h('div', { class: 'mv-holder' });
		const prevB = mbutton('prev', 'Previous (Left arrow)', () => step(-1), { cls: 'mv-nav mv-prev' });
		const nextB = mbutton('next', 'Next (Right arrow)', () => step(1), { cls: 'mv-nav mv-next' });
		const stage = h('div', { class: 'mv-stage' }, holder, prevB, nextB);

		const playB = mbutton('play', 'Play', () => togglePlay(), { cls: 'mv-playb' });
		const scrub = h('input', { type: 'range', class: 'mv-scrub', min: '0', max: '1', step: '0.01', value: '0', 'aria-label': 'Position in the video' });
		const clock = h('span', { class: 'mv-clock' });
		const speed = segmented(SPEEDS.map((s) => ({ value: String(s), label: `${s}×`, title: s === 1 ? 'Real time' : `${s} times faster` })), String(rate),
			(v) => setRate(+v), { label: 'Playback speed', cls: 'seg-sm' });
		const playRow = h('div', { class: 'mv-play' }, playB, scrub, clock, speed.el);
		const liveEl = h('p', { class: 'mv-od' });
		const zoomB = h('button', { type: 'button', class: 'btn btn-sm btn-quiet mv-zoom', onclick: () => zoomToClip() }, 'Zoom chart to this clip');
		const liveRow = h('div', { class: 'mv-live' }, liveEl, zoomB);

		const caption = h('input', { type: 'text', class: 'inp mv-caption', placeholder: 'Add a caption', 'aria-label': 'Caption', maxlength: '200' });
		const whenEl = h('p', { class: 'mv-when' });
		const offEl = h('p', { class: 'mv-off', hidden: true });
		const byEl = h('p', { class: 'mv-by', hidden: true });
		const runSel = h('select', { class: 'sel mv-run', 'aria-label': 'Run' });
		const runLbl = h('span', null, 'Run');
		const adjB = h('button', { type: 'button', class: 'mv-adj-b', 'aria-expanded': 'false' }, micon('clock', 16), h('span', { class: 'mv-adj-t' }, 'Adjust time'), h('span', { class: 'mv-adj-s' }));
		const adj = h('div', { class: 'mv-adj', hidden: true });
		adjB.setAttribute('aria-controls', adj.id = 'mv-adj' + titleId);
		const delT = h('span', null, 'Delete');
		const delB = h('button', { type: 'button', class: 'btn btn-sm btn-quiet btn-danger mv-del' }, micon('trash', 16), delT);
		const side = h('div', { class: 'mv-side' },
			caption, whenEl, offEl, byEl,
			h('label', { class: 'mv-field' }, runLbl, runSel),
			adjB, adj,
			h('div', { class: 'mv-actions' }, delB));
		const body = h('div', { class: 'mv-body' }, h('div', { class: 'mv-main' }, stage, playRow, liveRow), side);
		const dlg = h('dialog', { class: 'mv', 'aria-labelledby': titleId }, head, body);
		document.body.append(dlg);

		ui = { dlg, back, title, dockB, closeB, holder, stage, prevB, nextB, playRow, playB, scrub, clock, speed, caption, whenEl, offEl, byEl, runSel, runLbl, adjB, adj, delB, delT, liveRow, liveEl,
			id, adjust: !!adjust, scope: scope || 'one', filter, media: null, playing: false, raf: 0, switching: 0, after: null };

		caption.addEventListener('keydown', (e) => {
			e.stopPropagation();
			if (e.key === 'Enter') caption.blur();
			if (e.key === 'Escape') { caption.value = (byId(ui.id) || {}).caption || ''; }
		});
		caption.addEventListener('change', () => {
			const m = byId(ui.id);
			const v = caption.value.replace(/\s+/g, ' ').trim();
			if (m && v !== (m.caption || '')) changeMedia(ctx, new Map([[m.id, { caption: v }]]));
		});
		runSel.addEventListener('change', () => {
			const m = byId(ui.id);
			if (!m || !runSel.value || runSel.value === m.runId) return;
			const to = runSel.value;
			const patch = { runId: to };
			let note = '';
			// An item whose time matches no run is placed at the nearest end of the run it is moved to.
			if (notPlaced(ctx, { ...m, runId: to })) {
				const ms = clampIntoRun(ctx, m, to);
				patch.shiftS = Math.round((ms - m.atMs) / 1000);
				note = ms <= ctx.run(to).t0Ms ? ', at its start' : ', at its end';
			}
			changeMedia(ctx, new Map([[m.id, patch]]), { undoText: `Moved to ${ctx.shortName ? ctx.shortName(to) : ctx.nameOf(to)}${note}` });
		});
		adjB.addEventListener('click', () => {
			ui.adjust = !ui.adjust;
			renderAdjust();
		});
		delB.addEventListener('click', () => {
			const m = byId(ui.id);
			if (!m) return;
			const l = list();
			const i = l.findIndex((x) => x.id === m.id);
			const nb = l[i + 1] || l[i - 1];
			ui.after = nb ? nb.id : null;
			deleteMedia(ctx, m);
		});
		scrub.addEventListener('input', () => {
			const v = ui.holder.querySelector('video');
			if (!v) return;
			stopPlay();
			v.currentTime = +scrub.value;
			driveCursor(v);
		});
		scrub.addEventListener('keydown', (e) => e.stopPropagation());
		runSel.addEventListener('keydown', (e) => e.stopPropagation());

		// Swipe between items on touch.
		let sw = null;
		stage.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'mouse') return;
			sw = { x: e.clientX, y: e.clientY };
		});
		stage.addEventListener('pointerup', (e) => {
			if (!sw) return;
			const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
			sw = null;
			if (Math.abs(dx) > 50 && Math.abs(dy) < 60) step(dx < 0 ? 1 : -1);
		});
		stage.addEventListener('pointercancel', () => { sw = null; });

		dlg.addEventListener('keydown', onKey);
		dlg.addEventListener('close', () => {
			// The close event comes later than close(): skip the ones caused by switching between docked and modal.
			if (!ui || ui.dlg !== dlg) return;
			if (ui.switching > 0) {
				ui.switching--;
				return;
			}
			teardown();
		});
		dlg.addEventListener('click', (e) => {
			if (e.target === dlg && !docked) close();
		});
		present();
		show(id);
		(ui.adjust ? adjB : (nextB.disabled ? closeB : nextB)).focus({ preventScroll: true });
		ctx.emit('media:viewer', { open: true, docked: isDocked() });
	}

	const isDocked = () => docked && !isPhone();

	function present() {
		const { dlg } = ui;
		dlg.classList.toggle('is-docked', isDocked());
		document.body.classList.toggle('mv-docked-on', isDocked());
		ui.dockB.hidden = isPhone();
		ui.dockB.setAttribute('aria-pressed', String(isDocked()));
		const t = isDocked() ? 'Undock' : 'Dock beside the charts';
		ui.dockB.title = t;
		ui.dockB.setAttribute('aria-label', t);
		if (isDocked()) {
			const top = document.querySelector('.top');
			dlg.style.top = `${top ? Math.round(top.getBoundingClientRect().bottom) : 0}px`;
			dlg.show();
		} else {
			dlg.style.top = '';
			dlg.showModal();
		}
		adoptToasts();
	}

	// A modal dialog sits above the page, so its Undo toasts are shown inside it while it is open.
	let toastObs = null;
	function adoptToasts() {
		releaseToasts();
		if (!ui || isDocked()) return;
		const move = () => {
			const t = document.querySelector('body > .toasts');
			if (t && ui) ui.dlg.append(t);
		};
		move();
		toastObs = new MutationObserver(move);
		toastObs.observe(document.body, { childList: true });
	}

	function releaseToasts() {
		if (toastObs) toastObs.disconnect();
		toastObs = null;
		const t = document.querySelector('dialog.mv > .toasts');
		if (t) document.body.append(t);
	}

	function toggleDock() {
		docked = !isDocked();
		try {
			localStorage.setItem(DOCK_KEY, docked ? '1' : '0');
		} catch {
			// Session only.
		}
		ui.switching++;
		ui.dlg.close();
		present();
		ui.dockB.focus();
		ctx.emit('media:viewer', { open: true, docked: isDocked() });
		window.dispatchEvent(new Event('resize'));
	}

	function close() {
		if (!ui) return;
		if (ui.dlg.open) ui.dlg.close();
		teardown();
	}

	function teardown() {
		if (!ui) return;
		const { dlg, back } = ui;
		const itemId = ui.id;
		const backId = back && back.dataset ? back.dataset.id : null;
		stopPlay();
		ui = null;
		releaseToasts();
		dlg.remove();
		document.body.classList.remove('mv-docked-on');
		ctx.emit('media:viewer', { open: false });
		window.dispatchEvent(new Event('resize'));
		// The marker (or tile) it was opened from may have been rebuilt by an edit: find it again by id, else the
		// marker now holding this item, else the lane.
		const fromBlock = !!(back && back.closest && back.closest('.block-media'));
		const backKey = fromBlock && back.closest('[data-id]') ? back.closest('[data-id]').dataset.id : backId;
		const byData = (v) => {
			if (!v) return null;
			const tile = document.querySelector(`.block-media [data-id="${CSS.escape(v)}"] button`);
			const marker = document.querySelector(`.lane-media .ml-m[data-id="${CSS.escape(v)}"]`);
			return fromBlock ? tile || marker : marker || tile;
		};
		const laneOf = () => {
			const l = document.querySelector('.lane-media');
			if (l && !l.hasAttribute('tabindex')) l.tabIndex = -1;
			return l;
		};
		keepFocus(back && back.isConnected ? back : null, () => byData(backKey), () => byData(itemId), () => document.querySelector('.lane-media .ml-m[tabindex="0"]'), laneOf)();
	}

	function onKey(e) {
		const t = e.target;
		const typing = t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
		if (e.key === 'Escape') {
			if (isDocked()) {
				e.preventDefault();
				close();
			}
			return;
		}
		if (typing) return;
		if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
			if (t && t.closest && t.closest('[role=radiogroup]')) return;
			e.preventDefault();
			step(e.key === 'ArrowLeft' ? -1 : 1);
		} else if (e.key === ' ' && ui.media && ui.media.kind === 'video' && !(t && t.tagName === 'BUTTON')) {
			e.preventDefault();
			togglePlay();
		}
	}

	// ---------- showing an item ----------

	function step(d) {
		if (!ui) return;
		const l = list();
		const i = l.findIndex((m) => m.id === ui.id);
		const n = l[i + d];
		if (n) show(n.id);
	}

	function show(id) {
		stopPlay();
		ui.id = id;
		ui.media = null;
		render();
	}

	function render() {
		const m = byId(ui.id);
		if (!m) return;
		if (ui.filter && !list().some((x) => x.id === m.id)) ui.filter = null;
		const changedItem = !ui.media || ui.media.id !== m.id || ui.media.runId !== m.runId;
		const prev = ui.media;
		ui.media = m;
		if (changedItem || !prev || prev.kind !== m.kind) renderStage(m);
		renderInfo();
	}

	function renderStage(m) {
		const { holder } = ui;
		clear(holder);
		let url = '';
		try {
			url = ctx.store.mediaUrl(m);
		} catch {
			url = '';
		}
		const alt = m.caption || describe(ctx, m);
		const fail = () => {
			clear(holder);
			holder.append(h('div', { class: 'mv-none' }, micon(m.kind === 'video' ? 'video' : 'photo', 40),
				h('p', null, m.kind === 'video' ? 'This video cannot be played in this browser.' : 'This photo cannot be shown in this browser.'),
				h('p', { class: 'muted' }, 'It stays on the charts at its time.')));
		};
		if (!url) {
			const t = thumbSrc(ctx, m);
			if (t) holder.append(h('img', { class: 'mv-img mv-img-thumb', src: t, alt }));
			else fail();
		} else if (m.kind === 'video') {
			const v = h('video', { class: 'mv-video', src: url, preload: 'auto', playsinline: true, muted: true, poster: thumbSrc(ctx, m) || null, 'aria-label': alt, tabindex: '-1' });
			v.muted = true;
			v.addEventListener('error', fail);
			v.addEventListener('loadedmetadata', () => {
				ui && (ui.scrub.max = String(v.duration || m.durS || 1));
				renderClock(v);
			});
			v.addEventListener('ended', () => stopPlay());
			v.addEventListener('seeked', () => { renderClock(v); renderLive(); });
			v.addEventListener('click', () => togglePlay());
			holder.append(v);
			// Open at the chart cursor when it is inside this clip.
			const x = ctx.cursorX();
			const ms = x !== null ? msAtX(ctx, m.runId, x) : null;
			const s = ms !== null ? videoSeekS(m, ms) : null;
			if (s !== null) v.currentTime = s;
		} else {
			const img = h('img', { class: 'mv-img', src: url, alt, decoding: 'async' });
			img.addEventListener('error', fail);
			holder.append(img);
		}
		ui.playRow.hidden = m.kind !== 'video' || !url;
		ui.scrub.max = String(m.durS || 1);
		ui.scrub.value = '0';
		renderPlayB();
	}

	function renderInfo() {
		if (!ui) return;
		const m = byId(ui.id);
		if (!m) return;
		ui.media = m;
		const l = list();
		const i = l.findIndex((x) => x.id === m.id);
		ui.title.textContent = ui.filter === 'unplaced' ? `Not placed: ${i + 1} of ${l.length}` : `${kindWord(m)} ${i + 1} of ${l.length}`;
		const off = notPlaced(ctx, m);
		ui.offEl.hidden = !off;
		ui.offEl.textContent = off ? 'Its time matches no run in this report. Move it to a run, adjust its time or remove it.' : '';
		ui.runLbl.textContent = off ? 'Move to run' : 'Run';
		ui.delT.textContent = off ? 'Remove' : 'Delete';
		ui.prevB.disabled = i <= 0;
		ui.nextB.disabled = i < 0 || i >= l.length - 1;
		if (document.activeElement !== ui.caption) ui.caption.value = m.caption || '';
		// Other people's photos are read-only: no caption edits, run change, time adjustment or delete.
		const mine = canEdit(ctx, m);
		ui.caption.readOnly = !mine;
		ui.caption.placeholder = mine ? 'Add a caption' : '';
		ui.caption.hidden = !mine && !m.caption;
		ui.runSel.disabled = !mine;
		ui.adjB.hidden = !mine;
		ui.delB.hidden = !mine;
		if (!mine) ui.adjust = false;
		ui.byEl.hidden = mine || !m.by;
		ui.byEl.textContent = m.by ? `Added by ${m.by}` : '';
		const eff = effectiveMs(m);
		const verb = m.kind === 'video' ? 'Filmed' : 'Taken';
		// Far from its run (a wrong camera clock): the date with its year instead of thousands of hours.
		const run = ctx.run(m.runId);
		const far = run && Math.abs(eff - run.t0Ms) > 30 * 86400000;
		const when = far ? `${ctx.fmt.clock(eff)} ${new Date(eff).getUTCFullYear()}` : `${ctx.fmt.clock(eff)} · ${sinceStart(ctx, m)}`;
		ui.whenEl.textContent = `${verb} ${when}${m.kind === 'video' && m.durS > 0 ? ` · ${clipLength(m.durS)} long` : ''}`;
		// Run choices: the report's loaded runs.
		const sig = JSON.stringify(ctx.report().runs.map((r) => [r.id, ctx.nameOf(r.id), !!ctx.run(r.id)]));
		if (ui.runSel.dataset.sig !== sig) {
			clear(ui.runSel);
			for (const r of ctx.report().runs) if (ctx.run(r.id)) ui.runSel.append(h('option', { value: r.id }, ctx.shortName ? ctx.shortName(r.id) : ctx.nameOf(r.id)));
			ui.runSel.dataset.sig = sig;
		}
		ui.runSel.value = m.runId;
		renderLive();
		ui.runSel.style.setProperty('--c', ctx.colourVar(m.runId));
		const s = m.shiftS || 0;
		ui.adjB.querySelector('.mv-adj-s').textContent = s ? formatShift(s) : '';
		renderAdjust();
	}

	// ---------- adjust time ----------

	function scopeItems(m, scope = ui.scope) {
		if (scope === 'batch' && m.batch) return ctx.media().filter((x) => x.batch === m.batch);
		if (scope === 'run') return ctx.media().filter((x) => x.runId === m.runId);
		return [m];
	}

	function renderAdjust() {
		const { adj, adjB } = ui;
		adjB.setAttribute('aria-expanded', String(ui.adjust));
		adj.hidden = !ui.adjust;
		if (!ui.adjust) return;
		const m = byId(ui.id);
		if (!m) return;
		const keep = document.activeElement && adj.contains(document.activeElement) ? document.activeElement.dataset.k : null;
		clear(adj);
		const s = m.shiftS || 0;
		const warn = m.timeSrc === 'file' || m.timeSrc === 'exif-local';
		adj.append(h('p', { class: `mv-src ${warn ? 'is-warn' : ''}` }, sourceWords(m)));
		adj.append(h('div', { class: 'mv-times' },
			h('span', { class: 'mv-k' }, 'Original'), h('span', { class: 'mv-v' }, ctx.fmt.clock(m.atMs, true)),
			h('span', { class: 'mv-k' }, 'Now'), h('span', { class: 'mv-v mv-now' }, ctx.fmt.clock(effectiveMs(m), true), h('span', { class: `mv-shift ${s ? 'is-on' : ''}` }, formatShift(s)))));
		// Scope: this one, the whole upload, or every item on the run.
		const batchN = m.batch ? scopeItems(m, 'batch').length : 0;
		const runN = scopeItems(m, 'run').length;
		const opts = [{ value: 'one', label: 'This one' }];
		if (batchN > 1) opts.push({ value: 'batch', label: `All ${batchN} from this upload` });
		if (runN > 1 && runN !== batchN) opts.push({ value: 'run', label: `All ${runN} on ${ctx.shortName ? ctx.shortName(m.runId) : ctx.nameOf(m.runId)}` });
		if (!opts.some((o) => o.value === ui.scope)) ui.scope = 'one';
		if (opts.length > 1) {
			const fs = h('fieldset', { class: 'mv-scope' }, h('legend', null, 'Apply to'));
			const name = 'mv-scope-' + m.id;
			for (const o of opts) {
				const r = h('input', { type: 'radio', name, value: o.value, dataset: { k: 's' + o.value } });
				r.checked = o.value === ui.scope;
				r.addEventListener('change', () => { ui.scope = o.value; renderAdjust(); });
				r.addEventListener('keydown', (e) => e.stopPropagation());
				fs.append(h('label', { class: 'mv-radio' }, r, h('span', null, o.label)));
			}
			adj.append(fs);
		}
		const nudges = h('div', { class: 'mv-nudges', role: 'group', 'aria-label': 'Shift the time' });
		for (const [d, label, name] of NUDGES) {
			// The name starts with the visible text: "−1 h, earlier by an hour".
			nudges.append(h('button', { type: 'button', class: 'mv-nudge', 'aria-label': `${label}, ${name.toLowerCase()}`, title: name, dataset: { k: 'n' + d }, onclick: () => nudge(d) }, label));
		}
		adj.append(nudges);
		const toCursor = h('button', { type: 'button', class: 'btn btn-sm mv-tocursor', dataset: { k: 'cur' }, onclick: () => setToCursor() }, micon('target', 16), h('span', { class: 'mv-tocursor-t' }));
		const reset = h('button', { type: 'button', class: 'btn btn-sm btn-quiet', dataset: { k: 'reset' }, disabled: !scopeItems(m).some((x) => x.shiftS), onclick: () => resetShift() }, ui.scope === 'one' ? 'Reset' : 'Reset all');
		adj.append(h('div', { class: 'mv-adj-actions' }, toCursor, reset));
		ui.toCursor = toCursor;
		renderCursorBtn();
		if (keep) {
			const again = adj.querySelector(`[data-k="${keep}"]`);
			if (again && !again.disabled) again.focus({ preventScroll: true });
		}
	}

	function renderCursorBtn() {
		if (!ui || !ui.toCursor || !ui.toCursor.isConnected) return;
		const m = byId(ui.id);
		const x = cursorTime();
		const ok = m && x !== null && msAtX(ctx, m.runId, x) !== null;
		ui.toCursor.disabled = !ok;
		ui.toCursor.querySelector('.mv-tocursor-t').textContent = ok ? `Set to cursor (${ctx.fmt.x(x)})` : 'Set to cursor';
		ui.toCursor.title = ok ? 'Move it to the time under the chart cursor' : 'Point at a time on a chart first';
	}

	function cursorTime() {
		const x = ctx.cursorX();
		return x !== null && x !== undefined ? x : lastX;
	}

	function nudge(d) {
		const m = byId(ui.id);
		if (!m) return;
		const items = scopeItems(m);
		shiftItems(ctx, items, d);
		const now = byId(m.id);
		ctx.announce(`${items.length > 1 ? `${items.length} items` : kindWord(m)} moved ${formatShift(d)}; now ${formatShift(now ? now.shiftS : 0)} from the original`);
	}

	function setToCursor() {
		const m = byId(ui.id);
		const x = cursorTime();
		const target = m && x !== null ? msAtX(ctx, m.runId, x) : null;
		if (target === null) return;
		const d = Math.round((target - effectiveMs(m)) / 1000);
		if (!d) return;
		shiftItems(ctx, scopeItems(m), d, { toast: true });
	}

	function resetShift() {
		const m = byId(ui.id);
		if (!m) return;
		const items = scopeItems(m).filter((x) => x.shiftS);
		if (!items.length) return;
		changeMedia(ctx, new Map(items.map((x) => [x.id, { shiftS: 0 }])),
			{ undoText: items.length > 1 ? `${items.length} items back to their original times` : `${kindWord(m)} back to its original time` });
	}

	// ---------- video ----------

	function videoEl() {
		return ui ? ui.holder.querySelector('video') : null;
	}

	function renderClock(v) {
		if (!ui) return;
		const d = v.duration || (ui.media && ui.media.durS) || 0;
		ui.clock.textContent = `${clipLength(v.currentTime)} / ${clipLength(d)}`;
		if (document.activeElement !== ui.scrub) ui.scrub.value = String(v.currentTime);
	}

	function renderPlayB() {
		const b = ui.playB;
		b.replaceChild(micon(ui.playing ? 'pause' : 'play'), b.firstChild);
		const t = ui.playing ? 'Pause (Space)' : 'Play (Space)';
		b.title = t;
		b.setAttribute('aria-label', t);
	}

	function driveCursor(v) {
		const m = byId(ui.id);
		if (!m) return;
		const x0 = mediaX(ctx, m);
		if (x0 !== null) ctx.setCursor(x0 + v.currentTime, 'media');
		renderClock(v);
		renderLive();
	}

	// The chart's value(s) for this item's run at the cursor (or the clip's start), shown under a video.
	function renderLive() {
		if (!ui) return;
		const m = byId(ui.id);
		const isVid = !!m && m.kind === 'video';
		ui.liveRow.hidden = !isVid;
		if (!isVid) return;
		const x0 = mediaX(ctx, m);
		const v = videoEl();
		const x = x0 === null ? null : x0 + (v ? v.currentTime || 0 : 0);
		const c = document.querySelector('.block-chart .chart');
		const api = c && c.labChart;
		const rows = [];
		if (api && x !== null) {
			for (const l of api.lines()) {
				if (l.runId !== m.runId) continue;
				const val = valueAt(l, x, 90);
				if (Number.isFinite(val)) rows.push(`${metricLabel(l.key).label} ${ctx.fmt.num(val)}`);
			}
		}
		clear(ui.liveEl);
		ui.liveEl.append(h('span', { class: 'dot', style: { background: ctx.colourVar(m.runId) } }),
			rows.length ? rows.join(' · ') : 'No reading at this moment');
		ui.liveEl.title = 'The chart at this moment of the clip';
	}

	function zoomToClip() {
		const m = ui && byId(ui.id);
		const x0 = m ? mediaX(ctx, m) : null;
		if (x0 === null) return;
		const d = Math.max(m.durS || 0, 30);
		const pad = Math.max(d * 0.15, 15);
		ctx.setRange([x0 - pad, x0 + d + pad]);
		ctx.setCursor(x0 + ((videoEl() && videoEl().currentTime) || 0), 'media');
		ctx.announce('Chart zoomed to the clip');
	}

	function setRate(r) {
		rate = r;
		if (ui && ui.playing) {
			stopPlay();
			togglePlay();
		}
	}

	function togglePlay() {
		const v = videoEl();
		if (!v) return;
		if (ui.playing) return stopPlay();
		ui.playing = true;
		renderPlayB();
		if (v.ended || v.currentTime >= (v.duration || Infinity) - 0.05) v.currentTime = 0;
		// Up to 16x the browser plays the clip; faster, frames are stepped.
		const native = rate <= 16;
		let last = performance.now();
		let t = v.currentTime;
		if (native) {
			v.playbackRate = rate;
			v.play().catch(() => stopPlay());
		}
		const tick = (now) => {
			if (!ui || !ui.playing) return;
			if (!native) {
				t = Math.min(v.duration || 0, t + ((now - last) / 1000) * rate);
				last = now;
				if (!v.seeking) v.currentTime = t;
				if (t >= (v.duration || 0)) {
					driveCursor(v);
					return stopPlay();
				}
			}
			driveCursor(v);
			ui.raf = requestAnimationFrame(tick);
		};
		ui.raf = requestAnimationFrame(tick);
	}

	function stopPlay() {
		if (!ui) return;
		cancelAnimationFrame(ui.raf);
		const v = videoEl();
		if (v && !v.paused) v.pause();
		if (ui.playing) {
			ui.playing = false;
			renderPlayB();
		}
	}

	// Docked: the chart cursor drives the viewer.
	let seekT = 0;
	let lastSeek = 0;
	function follow(x) {
		const m = byId(ui.id);
		if (!m) return;
		const ms = msAtX(ctx, m.runId, x);
		const s = m.kind === 'video' && ms !== null ? videoSeekS(m, ms) : null;
		if (s !== null) return seekVideo(s);
		if (ui.adjust || document.activeElement === ui.caption) return;
		const hit = pickAt(ctx, x);
		if (hit && hit.m.id !== ui.id) {
			show(hit.m.id);
			const s2 = hit.m.kind === 'video' ? videoSeekS(hit.m, hit.ms) : null;
			if (s2 !== null) seekVideo(s2);
		}
	}

	function seekVideo(s) {
		stopPlay();
		const go = () => {
			seekT = 0;
			lastSeek = performance.now();
			const v = videoEl();
			if (v) v.currentTime = s;
		};
		clearTimeout(seekT);
		if (performance.now() - lastSeek > 125) go();
		else seekT = setTimeout(go, 125);
	}
}
