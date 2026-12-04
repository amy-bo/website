// AEP0.2 training clips in the guide's video slot. Loaded on demand by loader.js.
// Logic carried over from the stand-alone preview's app.js (views, manifest rule, player lifecycle, hls.js use,
// fallbacks, cue hiding), scoped to one <figure class="aep02-clips"> per page.
const PLAYER_KINDS = { anim: 1, still: 1 };
const HELD_BACK = 'One line of the script is held back from this preview.';
const LOAD_SLOW_MS = 25000;
const TOUCH = matchMedia('(pointer: coarse)').matches;
const LITE = matchMedia('(max-width: 899px)').matches || matchMedia('(pointer: coarse)').matches;
const DEMO = 'Demonstration only: no real part has changed. This shows what happens when a part is updated before its video is re-filmed.';

function el(tag, attrs, kids) {
	const e = document.createElement(tag);
	if (attrs) for (const k in attrs) {
		if (attrs[k] == null || attrs[k] === false) continue;
		if (k === 'text') e.textContent = attrs[k];
		else if (k === 'cls') e.className = attrs[k];
		else e.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
	}
	(kids || []).forEach((c) => { if (c != null) e.append(c); });
	return e;
}
const num = (v, d) => { const n = Number(v); return v != null && v !== '' && isFinite(n) ? n : d; };

// his script html: kept, but no scripts or handlers, links open in a new tab, cues removed
function cleanHTML(html, keepCues) {
	const t = document.createElement('template');
	t.innerHTML = String(html || '');
	if (!keepCues) dropCues(t.content);
	t.content.querySelectorAll('script,style,iframe,object,embed,link,meta,form,base,frame,frameset').forEach((n) => n.remove());
	t.content.querySelectorAll('*').forEach((e) => {
		Array.from(e.attributes).forEach((a) => {
			const n = a.name.toLowerCase();
			if (n.indexOf('on') === 0 || n === 'id' || n === 'style') e.removeAttribute(a.name);
			else if ((n === 'href' || n === 'src' || n === 'xlink:href' || n === 'action' || n === 'formaction') && /^\s*(javascript|vbscript|data:text)/i.test(a.value)) e.removeAttribute(a.name);
		});
		if (e.tagName === 'A') { e.setAttribute('target', '_blank'); e.setAttribute('rel', 'noopener noreferrer'); }
	});
	return t.content;
}
function dropCues(root) {
	root.querySelectorAll('.cue').forEach((c) => {
		const prev = c.previousSibling, next = c.nextSibling; let par = c.parentNode;
		c.remove();
		if (next && next.nodeType === 3 && (!prev || prev.nodeType !== 3 || /\s$/.test(prev.nodeValue))) next.nodeValue = next.nodeValue.replace(/^\s+/, '');
		else if (prev && prev.nodeType === 3 && (!next || next.nodeType !== 3)) prev.nodeValue = prev.nodeValue.replace(/\s+$/, '');
		while (par && par !== root && par.nodeType === 1 && !par.textContent.trim() && !par.querySelector('img,a,br ~ *')) { const up = par.parentNode; par.remove(); par = up; }
	});
	root.querySelectorAll('p,em,i,b,strong,span').forEach((e) => { if (!e.textContent.trim() && !e.querySelector('img,a')) e.remove(); });
	const f = root.querySelector('p'); if (f && f.firstChild && f.firstChild.nodeType === 3) f.firstChild.nodeValue = f.firstChild.nodeValue.replace(/^\s+/, '');
}

let noWebGL = null;
function webglOK() {
	if (noWebGL !== null) return !noWebGL;
	try {
		const c = document.createElement('canvas');
		const g = window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl'));
		noWebGL = !g;
		if (g) { const ext = g.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); }
	} catch (e) { noWebGL = true; }
	return !noWebGL;
}
function playerHash(p) {
	const l = p && p.left;
	if (!l || !PLAYER_KINDS[l.kind] || p.private === true) return null;
	const h = typeof l.hash === 'string' ? l.hash.replace(/^#/, '').trim() : '';
	return h || null;
}
const imageSrc = (p) => { const l = p && p.left; return l && l.kind === 'image' && typeof l.src === 'string' && l.src ? l.src : null; };
const webURL = (p) => { const l = p && p.left; return l && l.kind === 'web' && typeof l.url === 'string' && /^https?:\/\//i.test(l.url) ? l.url : null; };

function infoFor(clip, MAN) {
	const pages = (clip.pages || []).filter((p) => p && typeof p === 'object');
	const n3d = pages.filter((p) => !!playerHash(p)).length, has3d = n3d > 0;
	const m = Object.prototype.hasOwnProperty.call(MAN.clips, clip.id) ? MAN.clips[clip.id] : null;
	const video = m && m.video && typeof m.video.src === 'string' && m.video.src ? m.video : null;
	const rev = num(m && m.partsRevision, 1);
	const filmed = num(video && video.filmedAtPartsRevision, 1);
	const videoCurrent = !!video && filmed >= rev;
	return { pages, has3d, stepwise: has3d && n3d * 2 < pages.length, video, videoCurrent, stale: !!video && !videoCurrent, demo: !!(m && m.demonstration === true) };
}
const kind3d = (info) => (info.stepwise ? 'Step by step' : 'Interactive 3D');

let hlsPromise = null;
function loadHls(base) {
	if (window.Hls) return Promise.resolve(window.Hls);
	if (!hlsPromise) hlsPromise = new Promise((res, rej) => {
		const s = document.createElement('script');
		s.src = base + 'vendor/hls.light.min.js';
		s.onload = () => res(window.Hls);
		s.onerror = () => { hlsPromise = null; rej(new Error('hls.js')); };
		document.head.append(s);
	});
	return hlsPromise;
}
const getJSON = (url, optional) => fetch(url, { cache: 'no-cache', credentials: 'same-origin' })
	.then((r) => { if (!r.ok) { if (optional) return null; throw new Error(url + ' ' + r.status); } return r.json(); })
	.catch((e) => { if (optional) return null; throw e; });

export function mount(fig) {
	const BASE = fig.dataset.base;
	const ids = (fig.dataset.clips || '').split(' ').filter(Boolean);
	const q = (s) => fig.querySelector(s);
	const S = {
		slot: q('.aep02-slot'), cover: q('.aep02-cover'), bar: q('.aep02-bar'), choose: q('.aep02-choose'), views: q('.aep02-views'),
		status: q('.aep02-status'), notes: q('.aep02-notes'), steps: q('.aep02-steps'), count: q('.aep02-count'),
		back: q('[data-act=back]'), next: q('[data-act=next]'), replay: q('[data-act=replay]'), text: q('.aep02-text'), hint: q('.aep02-hint'),
	};
	S.hint.textContent = TOUCH ? 'Drag to turn, pinch to zoom' : 'Drag to turn, scroll to zoom';
	let BYID = {}, cur = null, player = null, vid = null;
	const failed3d = {};
	const can3d = (info, id) => info.has3d && !failed3d[id] && noWebGL !== true;
	const viewsFor = (info, id) => { const v = []; if (info.video) v.push('video'); if (can3d(info, id)) v.push('3d'); else if (info.stale) v.push('text'); return v; };
	const defaultView = (info, id) => (info.videoCurrent ? 'video' : can3d(info, id) ? '3d' : 'text');

	// ---- address: #clip-<id> picks the clip, ?view=3d|video the view; replaceState only, so nothing scrolls
	function readRoute() {
		const m = /^#clip-(.+)$/.exec(location.hash);
		const id = m ? decodeURIComponent(m[1]) : '';
		const v = new URLSearchParams(location.search).get('view') || '';
		return { id: ids.includes(id) ? id : '', view: v.toLowerCase() };
	}
	function writeRoute() {
		if (!cur) return;
		const u = new URL(location.href);
		if (cur.view !== defaultView(cur.info, cur.id)) u.searchParams.set('view', cur.view === '3d' ? '3d' : cur.view); else u.searchParams.delete('view');
		const own = /^#clip-/.test(u.hash) || !u.hash;
		if (own) u.hash = cur.id === ids[0] && !/^#clip-/.test(location.hash) ? '' : 'clip-' + cur.id;
		if (u.href !== location.href) history.replaceState(history.state, '', u.href);
	}

	function choose(id, view, fromUser) {
		const rec = BYID[id]; if (!rec) return;
		if (cur && cur.id !== id) teardownVideo();
		const info = rec.info;
		const vs = viewsFor(info, id);
		cur = { id, clip: rec.clip, info, view: null, step: 0, note: '' };
		if (S.choose) {
			S.choose.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.clip === id)));
			// on a phone the clip row scrolls sideways: bring the current clip into view without moving the page
			const b = S.choose.querySelector('[aria-pressed="true"]'), c = S.choose;
			if (b && c.scrollWidth > c.clientWidth) {
				const l = b.offsetLeft, r = l + b.offsetWidth;
				if (l < c.scrollLeft) c.scrollLeft = l - 8; else if (r > c.scrollLeft + c.clientWidth) c.scrollLeft = r - c.clientWidth + 8;
			}
		}
		setView(vs.includes(view) ? view : defaultView(info, id), 0);
		if (fromUser) writeRoute();
	}

	function renderViews() {
		const info = cur.info, vs = viewsFor(info, cur.id);
		S.views.textContent = '';
		S.views.hidden = vs.length < 2;
		if (vs.length > 1) vs.forEach((v) => {
			const label = v === 'video' ? (info.videoCurrent ? 'Video' : 'Video (filmed before the update)') : v === '3d' ? kind3d(info) : 'Script';
			S.views.append(el('button', { type: 'button', 'data-view': v, 'aria-pressed': String(v === cur.view), text: label }));
		});
		S.bar.hidden = !S.choose && S.views.hidden;
	}
	function renderNotes() {
		const info = cur.info, v = cur.view, lines = [];
		let label;
		if (v === 'video') label = info.videoCurrent ? '' : 'Video (filmed before the update)';
		else if (v === '3d') label = info.videoCurrent ? '' : kind3d(info) + (info.stale ? ': updated since the video was filmed' : ': video coming');
		else label = info.stale ? 'Updated since the video was filmed' : 'Video coming';
		const pressed = S.views.hidden ? null : S.views.querySelector('[aria-pressed="true"]');
		S.status.textContent = pressed && pressed.textContent === label ? '' : label;
		if (cur.note) lines.push(cur.note);
		if (info.demo) lines.push(DEMO);
		S.notes.textContent = '';
		lines.forEach((t) => S.notes.append(el('p', { text: t })));
	}
	function setView(view, step) {
		cur.view = view;
		if (step != null) cur.step = step;
		renderViews();
		renderNotes();
		S.slot.classList.toggle('svid', view === 'video');
		S.slot.hidden = view === 'text';
		S.hint.hidden = view !== '3d';
		S.steps.hidden = view !== '3d';
		const poster = S.slot.querySelector('.aep02-poster'); if (poster) poster.remove();
		if (view !== '3d') destroyPlayer();
		if (view !== 'video') teardownVideo();
		clearStageExtras();
		if (view === 'video') { renderScript(true); mountVideo(); }
		else if (view === '3d') {
			if (!webglOK()) return fallbackFrom3d('This browser cannot show the interactive 3D, so the script is shown as text.');
			showStep(cur.step, false);
		} else renderScript(false);
	}

	// ---- script words
	function pageNode(p, withLink) {
		if (p.private === true) return el('div', { cls: 'aep02-page aep02-held' }, [el('p', { text: HELD_BACK })]);
		const d = el('div', { cls: 'aep02-page' });
		const img = imageSrc(p);
		if (img && cur.view !== '3d') d.append(el('img', { src: img, alt: '', loading: 'lazy' }));
		if (p.html) d.append(cleanHTML(p.html, p.cueOnly === true)); else d.append(el('p', { text: String(p.text || '') }));
		const u = withLink && webURL(p);
		if (u) d.append(el('p', null, ['Open the guide page: ', el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text: u })]));
		return d;
	}
	function renderScript(folded) {
		S.text.textContent = '';
		const box = folded ? el('details', null, [el('summary', { text: 'Script' })]) : S.text;
		let lastURL = null;
		cur.info.pages.forEach((p) => { const u = webURL(p); box.append(pageNode(p, !!u && u !== lastURL)); if (u) lastURL = u; });
		if (folded) S.text.append(box);
	}

	// ---- 3D steps
	function effectiveLeft(i) {
		const pages = cur.info.pages; let whole = null;
		for (let j = i; j >= 0; j--) {
			const h = playerHash(pages[j]);
			if (h && j > 0 && !/(^|&)(seg=|t=|check)/.test(h)) { whole = whole || h; continue; }
			if (h) return { type: 'player', hash: h, own: j === i };
			const im = imageSrc(pages[j]); if (im) return { type: 'image', src: im, own: j === i };
		}
		if (whole) return { type: 'player', hash: whole, own: false };
		return { type: 'none' };
	}
	function showStep(i, user) {
		const pages = cur.info.pages, n = pages.length;
		cur.step = Math.max(0, Math.min(n - 1, i));
		S.text.textContent = '';
		S.text.append(pageNode(pages[cur.step], true));
		S.count.textContent = 'Step ' + (cur.step + 1) + ' of ' + n;
		S.back.disabled = cur.step === 0;
		S.next.disabled = cur.step === n - 1;
		const eff = effectiveLeft(cur.step);
		clearStageExtras();
		S.hint.hidden = eff.type !== 'player';
		if (eff.type === 'player') { ensurePlayer(eff.hash, eff.own); S.replay.hidden = isStill(eff.hash); }
		else if (eff.type === 'image') {
			S.slot.insertBefore(el('img', { cls: 'aep02-left', src: eff.src, alt: '' }), S.cover);
			if (player) player.iframe.style.visibility = 'hidden';
			S.replay.hidden = true;
		} else {
			// before the clip's first picture: that picture, held still (no animation, no Replay)
			let ahead = null;
			for (let j = cur.step + 1; j < n && !ahead; j++) ahead = playerHash(pages[j]);
			if (ahead) { ensurePlayer(stillOf(ahead), false); S.hint.hidden = false; }
			else if (player) player.iframe.style.visibility = 'hidden';
			S.replay.hidden = true;
		}
	}
	function goStep(d) {
		if (!cur || cur.view !== '3d') return;
		const i = cur.step + d;
		if (i < 0 || i >= cur.info.pages.length) return;
		showStep(i, true);
	}
	function clearStageExtras() {
		S.slot.querySelectorAll('img.aep02-left').forEach((n) => n.remove());
		if (player) player.iframe.style.visibility = '';
	}
	const fullHash = (h) => h + '&once&embed' + (LITE ? '&lite' : '');
	const idOf = (h) => decodeURIComponent(h.split('&')[0]);
	// a still of a clip's picture: its own time for a still, the start of a segment, or 0 for the whole clip
	const stillOf = (h) => { if (isStill(h)) return h; const m = /(?:^|&)seg=([\d.]+)/.exec(h); return h.split('&')[0] + '&t=' + (m ? m[1] : '0'); };
	const isStill = (h) => /(^|&)(t=|check)/.test(h);
	function setCover(t) { S.cover.textContent = t || ''; S.cover.hidden = !t; }
	function ensurePlayer(hash, own) {
		const full = fullHash(hash);
		const title = 'Interactive 3D: ' + cur.id + ' ' + (cur.clip.title || '');
		if (!player) {
			const f = el('iframe', { title, src: BASE + 'player.html#' + full, referrerpolicy: 'same-origin' });
			player = { iframe: f, hash: full, clipId: idOf(hash), loaded: false, waiting: true, ready: false, pending: null, timer: 0 };
			f.addEventListener('load', () => {
				if (!player || player.iframe !== f) return;
				player.ready = true;
				if (player.pending) { const p = player.pending; player.pending = null; navPlayer(p); }
			});
			S.slot.insertBefore(f, S.cover);
			waitFor();
			return;
		}
		player.iframe.title = title;
		if (player.hash === full) { if (own && !isStill(hash)) post({ aep: 'replay' }); return; }
		const reload = idOf(hash) !== player.clipId || isStill(hash) || isStill(player.hash);
		player.hash = full; player.clipId = idOf(hash);
		if (reload) waitFor();
		if (!player.ready) { player.pending = full; return; }
		navPlayer(full);
	}
	function navPlayer(full) {
		// only the fragment changes, on the player's own current address (the host redirects player.html to player)
		try { const loc = player.iframe.contentWindow.location; loc.replace(loc.href.split('#')[0] + '#' + full); }
		catch (e) { player.iframe.src = BASE + 'player.html#' + full; }
	}
	function waitFor() {
		player.waiting = true;
		setCover('Loading the 3D model');
		clearTimeout(player.timer);
		player.timer = setTimeout(() => { if (player && player.waiting) setCover('Loading the 3D model. This can take a while on a slow connection.'); }, LOAD_SLOW_MS);
	}
	function post(m) { try { if (player && player.iframe.contentWindow) player.iframe.contentWindow.postMessage(m, location.origin === 'null' ? '*' : location.origin); } catch (e) {} }
	function destroyPlayer() {
		if (!player) return;
		post({ aep: 'pause' });
		clearTimeout(player.timer);
		player.iframe.remove();
		player = null;
		setCover('');
	}
	function fallbackFrom3d(msg) {
		destroyPlayer();
		failed3d[cur.id] = true;
		cur.note = msg;
		let v = cur.info.video ? 'video' : 'text';
		if (v === 'video' && vid && vid.failed) v = 'text';
		setView(v);
	}
	addEventListener('message', (e) => {
		if (!player || e.source !== player.iframe.contentWindow) return;
		const d = e.data; if (!d || typeof d !== 'object') return;
		if (d.aep === 'loaded') { player.loaded = true; player.waiting = false; clearTimeout(player.timer); setCover(''); }
		else if (d.aep === 'error') {
			if (player.waiting) fallbackFrom3d('The interactive 3D could not start on this device, so the script is shown as text.');
			else if (window.console) console.warn('player:', d.msg);
		} else if (d.aep === 'key' && d.type === 'keydown') onKey({ key: d.key, altKey: d.altKey, ctrlKey: d.ctrlKey, metaKey: d.metaKey, shiftKey: d.shiftKey, preventDefault() {} }, true);
	});
	// arrow keys step the 3D only when the keys come from the player itself (the guide page keeps its own keys)
	function onKey(e, fromPlayer) {
		if (!fromPlayer || !cur || cur.view !== '3d' || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
		if (e.key === 'ArrowRight') { e.preventDefault(); goStep(1); }
		else if (e.key === 'ArrowLeft') { e.preventDefault(); goStep(-1); }
	}

	// ---- video
	function mountVideo() {
		const info = cur.info, clipId = cur.id, src = new URL(info.video.src, new URL(BASE, location.href)).href;
		const poster = info.video.poster ? new URL(info.video.poster, new URL(BASE, location.href)).href : null;
		const v = el('video', { controls: true, playsinline: true, 'webkit-playsinline': true, preload: 'metadata', poster });
		v.setAttribute('aria-label', 'Video: ' + clipId + ' ' + (cur.clip.title || ''));
		S.slot.insertBefore(v, S.cover);
		const me = (vid = { video: v, hls: null, failed: false, clipId});
		function fail() { if (me.failed || vid !== me) return; me.failed = true; setTimeout(failNow, 0); }
		function failNow() {
			if (vid !== me || !cur || cur.id !== clipId || cur.view !== 'video') return;
			const to3d = can3d(cur.info, cur.id) && webglOK();
			cur.note = to3d ? 'The video could not be played here, so the interactive 3D is shown instead.' : 'The video could not be played here, so the script is shown as text.';
			setView(to3d ? '3d' : 'text');
		}
		v.addEventListener('error', fail);
		const native = !!v.canPlayType('application/vnd.apple.mpegurl');
		// hls.js whenever the browser supports it (iPhone too, through ManagedMediaSource): the host ignores Range requests,
		// which native HLS players lean on. Native HLS only where hls.js cannot run. No autoplay.
		loadHls(BASE).then((Hls) => {
			if (vid !== me) return;
			if (Hls && Hls.isSupported()) {
				// the stream starts loading at the first play: until then the poster shows (a loaded first frame would hide it)
				const h = new Hls({ maxBufferLength: 30, enableWorker: true, autoStartLoad: false });
				v.addEventListener('play', () => { if (me.hls === h) h.startLoad(); }, { once: true });
				me.hls = h;
				h.on(Hls.Events.ERROR, (ev, data) => { if (me.hls === h && vid === me && data && data.fatal) fail(); });
				h.loadSource(src);
				h.attachMedia(v);
			} else if (native) v.src = src;
			else fail();
		}).catch(() => { if (native) v.src = src; else fail(); });
	}
	function teardownVideo() {
		if (!vid) return;
		const me = vid, v = me.video, h = me.hls;
		vid = null; me.hls = null;
		try { v.pause(); } catch (e) {}
		if (h) { try { h.off(window.Hls.Events.ERROR); h.destroy(); } catch (e) {} }
		v.removeAttribute('src'); try { v.load(); } catch (e) {}
		v.remove();
	}

	// ---- wiring
	S.back.addEventListener('click', () => goStep(-1));
	S.next.addEventListener('click', () => goStep(1));
	S.replay.addEventListener('click', () => { if (player) post({ aep: 'replay' }); });
	S.views.addEventListener('click', (e) => {
		const b = e.target.closest('button[data-view]'); if (!b || !cur || b.dataset.view === cur.view) return;
		cur.note = ''; setView(b.dataset.view, 0); writeRoute();
	});
	if (S.choose) S.choose.addEventListener('click', (e) => {
		const b = e.target.closest('button[data-clip]'); if (!b || (cur && b.dataset.clip === cur.id)) return;
		choose(b.dataset.clip, '', true);
	});
	addEventListener('hashchange', () => { const r = readRoute(); if (r.id && (!cur || r.id !== cur.id)) choose(r.id, r.view, false); });

	return Promise.all([getJSON(BASE + 'data/training.json'), getJSON(BASE + 'data/manifest.json', true)]).then(([DATA, M]) => {
		const MAN = M && typeof M === 'object' && M.clips && typeof M.clips === 'object' ? M : { clips: {} };
		for (const ch of (DATA && DATA.chapters) || []) for (const c of ch.clips || []) {
			if (!c || c.id == null || !ids.includes(String(c.id))) continue;
			c.id = String(c.id);
			const info = infoFor(c, MAN);
			if (info.pages.length) BYID[c.id] = { clip: c, info };
		}
		const r = readRoute();
		const first = r.id && BYID[r.id] ? r.id : ids.find((id) => BYID[id]);
		if (!first) { fig.hidden = true; return; }
		choose(first, r.view === '3D' ? '3d' : r.view, false);
	}).catch(() => {
		S.status.textContent = 'The training could not be loaded. Please reload the page.';
	});
}

for (const fig of document.querySelectorAll('figure.aep02-clips')) mount(fig);
