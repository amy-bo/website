// amybo.org DSP: zooming every chart on the chart page (/dsp/), which is also every chart framed in a write-up.
//   Mouse: drag across a chart. The box you are drawing is shown, with the range it will zoom to, before you let go;
//          an essentially sideways drag zooms time only and the box is drawn full height. Escape cancels.
//   Trackpad: pinch (or Ctrl or Cmd + scroll wheel) zooms in and out where the pointer is; a sideways swipe moves along.
//   Touch: pinch with two fingers zooms in and out; one finger sideways moves along once zoomed; up and down still scrolls.
//   Buttons above the charts: Zoom in, Zoom out (back one step, or twice as wide), Reset zoom. Double-click also resets.
// The page itself (index.html) owns the state: window.DSP_X gives the current and full time range and applies a new one.
(() => {
	'use strict';
	const L = window.DSP_LIB;
	const X = () => window.DSP_X;
	let win = { key: null, r: null }; // a zoom inside one OFF window (window mode), not saved with a view
	const hist = []; // earlier zooms, for Zoom out
	const coarse = matchMedia('(pointer: coarse)').matches;

	function snapshot() { const x = X(); return { r: x.range(), yz: JSON.parse(JSON.stringify(x.yz() || {})) }; }
	function push() { hist.push(snapshot()); if (hist.length > 50) hist.shift(); }
	const minSpan = () => (X().win() ? 5 : 1 / 120); // 5 s in an OFF window, 30 s over time
	function zoomTo(r, ykey, yr) { push(); X().apply(L.isFull(r, X().full()) ? null : r, ykey, yr); }
	function zoomed() { const x = X(); return !L.isFull(x.range(), x.full()) || Object.keys(x.yz() || {}).length > 0; }

	// While a pinch, wheel or pan is under way the charts are only rescaled; the page rebuilds once it stops.
	let pending = null, timer = null;
	function live(r) {
		pending = r;
		for (const p of X().plots()) p.setScale('x', { min: r[0], max: r[1] });
	}
	function commitSoon(ms) { clearTimeout(timer); timer = setTimeout(commit, ms); }
	function commit() { clearTimeout(timer); if (!pending) return; const r = pending; pending = null; zoomTo(r); }
	const cur = (u) => pending || [u.scales.x.min, u.scales.x.max];

	function attach(u, ykey) {
		// A browser may drop a canvas under memory pressure (very tall pages on phones); draw it again when it comes back.
		u.ctx.canvas.addEventListener('contextrestored', () => u.redraw(false, true));
		const over = u.over;
		over.style.touchAction = 'pan-y';
		over.style.cursor = 'crosshair';
		over.title = coarse ? 'Pinch to zoom; once zoomed, drag sideways to move along' : 'Drag to zoom in; double-click to show everything';
		over.addEventListener('dblclick', (e) => { e.preventDefault(); reset(); });

		// ---- the marquee (mouse and pen) ----
		let drag = null;
		const box = document.createElement('div');
		box.className = 'zsel'; box.hidden = true;
		box.innerHTML = '<span class="zlab"></span>';
		over.appendChild(box);
		const xy = (e) => { const b = over.getBoundingClientRect(); return [Math.max(0, Math.min(b.width, e.clientX - b.left)), Math.max(0, Math.min(b.height, e.clientY - b.top))]; };
		const fx = (v) => { const s = u.series[0]; return s && s.value ? s.value(u, v) : v.toFixed(2); };
		const fy = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toPrecision(3));
		function shape(e) {
			const [x, y] = xy(e), dx = x - drag.x, dy = y - drag.y, mode = L.marqueeMode(dx, dy);
			drag.mode = mode;
			if (!mode) { box.hidden = true; return; }
			const H = over.getBoundingClientRect().height;
			const left = Math.min(x, drag.x), w = Math.abs(dx), top = mode === 'x' ? 0 : Math.min(y, drag.y), h = mode === 'x' ? H : Math.abs(dy);
			Object.assign(drag, { left, w, top, h });
			Object.assign(box.style, { left: left + 'px', width: w + 'px', top: top + 'px', height: h + 'px' });
			box.classList.toggle('xonly', mode === 'x');
			const a = u.posToVal(left, 'x'), b = u.posToVal(left + w, 'x');
			let t = 'Zoom to ' + fx(a) + ' – ' + fx(b);
			if (mode === 'xy') t += ', ' + fy(u.posToVal(top + h, 'y')) + ' to ' + fy(u.posToVal(top, 'y'));
			box.firstChild.textContent = t;
			box.classList.toggle('flip', left > over.getBoundingClientRect().width / 2);
			box.hidden = false;
		}
		function end(e, cancel) {
			if (!drag) return;
			const d = drag; drag = null; box.hidden = true;
			try { over.releasePointerCapture(d.id); } catch (err) {}
			removeEventListener('keydown', esc, true);
			if (cancel || !d.mode || d.w < 6) return;
			const r = [u.posToVal(d.left, 'x'), u.posToVal(d.left + d.w, 'x')];
			if (d.mode === 'xy' && d.h >= 6) zoomTo(L.clampRange(r, X().full(), minSpan()), ykey, [u.posToVal(d.top + d.h, 'y'), u.posToVal(d.top, 'y')]);
			else zoomTo(L.clampRange(r, X().full(), minSpan()));
		}
		const esc = (e) => { if (e.key === 'Escape') { e.preventDefault(); end(e, true); } };

		// ---- touch: pinch and pan ----
		const touches = new Map();
		let pinch = null, pan = null;
		over.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'touch') {
				touches.set(e.pointerId, xy(e)[0]);
				if (touches.size === 2) {
					const ids = [...touches.entries()].sort((a, b) => a[1] - b[1]).map((t) => t[0]);
					pinch = { r0: cur(u), p0: ids.map((id) => touches.get(id)), ids }; pan = null;
					for (const id of touches.keys()) try { over.setPointerCapture(id); } catch (err) {}
				} else if (touches.size === 1) pan = { x: xy(e)[0], y: e.clientY, r0: cur(u), on: false, id: e.pointerId };
				return;
			}
			if (e.button !== 0) return;
			const [x, y] = xy(e);
			drag = { x, y, id: e.pointerId, mode: null };
			over.setPointerCapture(e.pointerId);
			addEventListener('keydown', esc, true);
			e.preventDefault();
		});
		over.addEventListener('pointermove', (e) => {
			if (e.pointerType === 'touch') {
				if (!touches.has(e.pointerId)) return;
				touches.set(e.pointerId, xy(e)[0]);
				const W = over.getBoundingClientRect().width;
				if (pinch && touches.size >= 2) {
					// The same two fingers, left one first as when they touched (if they cross, the range stays put).
					live(L.pinchRange(pinch.r0, X().full(), pinch.p0, pinch.ids.map((id) => touches.get(id)), W, minSpan()));
				} else if (pan && !L.isFull(pan.r0, X().full())) {
					const dx = xy(e)[0] - pan.x, dy = e.clientY - pan.y;
					if (!pan.on && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) { pan.on = true; try { over.setPointerCapture(pan.id); } catch (err) {} }
					if (pan.on) live(L.panBy(pan.r0, X().full(), (-dx / W) * (pan.r0[1] - pan.r0[0])));
				}
				return;
			}
			if (drag) shape(e);
		});
		const up = (e) => {
			if (e.pointerType === 'touch') {
				touches.delete(e.pointerId);
				if (touches.size < 2 && pinch) { pinch = null; commitSoon(0); }
				if (!touches.size) { if (pan && pan.on) commitSoon(0); pan = null; }
				return;
			}
			end(e, e.type === 'pointercancel');
		};
		over.addEventListener('pointerup', up);
		over.addEventListener('pointercancel', up);

		// ---- wheel and trackpad ----
		over.addEventListener('wheel', (e) => {
			const W = over.getBoundingClientRect().width, r = cur(u);
			if (e.ctrlKey || e.metaKey) { // a trackpad pinch arrives as Ctrl + wheel
				e.preventDefault();
				const f = Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * (e.deltaMode ? 0.05 : 0.01))));
				live(L.zoomAt(r, X().full(), u.posToVal(xy(e)[0], 'x'), f, minSpan()));
				commitSoon(350);
			} else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !L.isFull(r, X().full())) { // a sideways swipe moves along
				e.preventDefault();
				live(L.panBy(r, X().full(), (e.deltaX / W) * (r[1] - r[0])));
				commitSoon(350);
			}
		}, { passive: false });
		// Safari's own trackpad pinch.
		let g = null;
		over.addEventListener('gesturestart', (e) => { e.preventDefault(); g = { r0: cur(u), c: u.posToVal(xy(e)[0], 'x') }; });
		over.addEventListener('gesturechange', (e) => { if (!g) return; e.preventDefault(); live(L.zoomAt(g.r0, X().full(), g.c, 1 / Math.max(0.05, e.scale), minSpan())); });
		over.addEventListener('gestureend', (e) => { if (!g) return; e.preventDefault(); g = null; commitSoon(0); });
		bar();
	}

	function reset() { hist.length = 0; win = { key: null, r: null }; pending = null; X().apply(null, null, null, true); }
	function zoomIn() { const x = X(), r = x.range(); zoomTo(L.zoomAt(r, x.full(), null, 0.5, minSpan())); }
	function zoomOut() {
		const x = X();
		const prev = hist.pop();
		if (prev) { x.restore(prev); return; }
		const r = L.zoomAt(x.range(), x.full(), null, 2, minSpan());
		x.apply(L.isFull(r, x.full()) ? null : r, null, null, true);
	}

	// The buttons, above the first chart.
	function bar() {
		const el = document.getElementById('zbar');
		if (!el || !X()) return;
		if (!el.dataset.ready) {
			el.dataset.ready = '1';
			el.setAttribute('role', 'group'); el.setAttribute('aria-label', 'Zoom');
			el.innerHTML = '<button type="button" id="zin" aria-label="Zoom in">+ Zoom in</button><button type="button" id="zout" aria-label="Zoom out">− Zoom out</button><button type="button" id="zreset" class="pri">Reset zoom</button>' +
				'<span class="zhint">' + (coarse ? 'Pinch to zoom; zoomed in, drag sideways to move along.' : document.documentElement.classList.contains('embed') ? 'Drag across the chart to zoom in; pinch or Ctrl + scroll to zoom.' : 'Drag across a chart to zoom in: a sideways drag zooms time only. Pinch or Ctrl + scroll zooms in and out. Double-click shows everything.') + '</span>';
			el.querySelector('#zin').onclick = zoomIn;
			el.querySelector('#zout').onclick = zoomOut;
			el.querySelector('#zreset').onclick = reset;
		}
		const z = zoomed();
		el.querySelector('#zout').disabled = !z;
		el.querySelector('#zreset').disabled = !z;
		el.classList.toggle('on', z);
	}

	window.DSP_ZOOM = {
		attach, bar, reset,
		/** The x range to draw in window mode: the window's own zoom if this is the window it was made in. */
		winRange(key, len) { return win.key === key && win.r ? win.r : [0, len]; },
		setWin(key, r) { win = r ? { key, r } : { key: null, r: null }; },
		forget() { hist.length = 0; },
	};

	// A framed chart tells the write-up how tall it is, so the frame fits it without a scroll bar of its own.
	if (document.documentElement.classList.contains('embed') && window.parent !== window) {
		let last = 0;
		const tell = () => { const h = Math.ceil(document.documentElement.getBoundingClientRect().height); if (Math.abs(h - last) > 2) { last = h; parent.postMessage({ dspEmbedHeight: h }, location.origin); } };
		new ResizeObserver(tell).observe(document.documentElement);
		addEventListener('load', tell);
	}

	const css = `
.u-over{touch-action:pan-y}
.zsel{position:absolute;border:2px dashed var(--pru);background:light-dark(rgba(11,79,138,.14),rgba(111,168,220,.20));pointer-events:none;z-index:5;box-sizing:border-box}
.zsel.xonly{border-top:0;border-bottom:0;border-left-style:solid;border-right-style:solid}
.zsel .zlab{position:absolute;top:4px;left:4px;white-space:nowrap;font:12px/1.3 Literata,Georgia,serif;background:var(--pru);color:var(--bg);padding:2px 6px;border-radius:4px}
.zsel.flip .zlab{left:auto;right:4px}
.zbar{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center;margin:4px 0 6px}
.zbar button{min-height:32px;font-size:13px;padding:0 10px}
.zbar .zhint{font-size:12px;color:var(--ink2);flex:1 1 220px}
.u-select{display:none}`;
	const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
})();
