// A ranking inside a write-up ({{rank}} in its text): each signed-in reader puts the story owner's list in order, most
// likely first, and may add their own item (Other, short title). Results are Borda points (in an order of n items the
// first gets n points, the last 1), owners and viewers counted separately, shown once you have ranked or the vote closes.
// Uses the same /api/dsp/poll and /api/dsp/vote as the vote at the foot of the page (poll kind 'rank').
(function () {
	'use strict';
	const D = window.DSP, R = window.DSP_ROUTE || {};
	if (!D || !R.exp || R.detail) return;
	const esc = D.esc;
	let me = null, poll = null, order = null, dirty = false, box = null, loading = null;

	const label = (c) => {
		if (c.startsWith('o:')) { const o = poll.options.find((o) => 'o:' + o.key === c); return o ? esc(o.label) : esc(c); }
		const s = poll.suggestions.find((s) => 's:' + s.id === c);
		return s ? 'Other: ' + esc(s.title) + ' <span class="meta">(' + esc(s.by) + ')</span>' : 'A removed suggestion';
	};
	const all = () => [...poll.options.map((o) => 'o:' + o.key), ...poll.suggestions.map((s) => 's:' + s.id)];

	function results() {
		const r = poll.results;
		if (!r) return '<p class="meta">The totals appear once you have saved your order, and for everyone when the ranking closes.</p>';
		const col = (role, title) => {
			const rows = all().map((c) => [c, (r[role][c] || { points: 0, first: 0 })]).sort((a, b) => b[1].points - a[1].points);
			const max = Math.max(1, ...rows.map(([, e]) => e.points));
			return '<div class="rkcol" data-role="' + role + '"><h4>' + title + ' <span class="meta">(' + r.total[role] + ' ranked)</span></h4><ol class="rkres">' +
				rows.map(([c, e]) => '<li><div class="rl"><span>' + label(c) + '</span><b>' + e.points + ' pts' + (e.first ? ', ' + e.first + ' first' : '') + '</b></div><div class="rb"><span style="width:' + Math.round(100 * e.points / max) + '%"></span></div></li>').join('') + '</ol></div>';
		};
		return '<div class="rkgrid">' + col('owner', 'Owners: the ' + esc(poll.expLabel || R.exp.toUpperCase()) + ' class') + col('viewer', 'Viewers') + '</div><p class="meta">Points: in an order of n reasons, the first gets n points and the last 1.</p>';
	}

	function render() {
		if (!box) return;
		if (!poll) { box.hidden = true; return; }
		box.hidden = false;
		if (!order) { const mine = Array.isArray(poll.myChoice) ? poll.myChoice.filter((c) => all().includes(c)) : []; order = mine.length ? [...mine, ...all().filter((c) => !mine.includes(c))] : all(); }
		const open = poll.status === 'open';
		let h = '<h3>' + esc(poll.question) + (open ? '' : ' <span class="rkclosed">(closed)</span>') + '</h3>';
		if (!me || me.error) h += '<p class="meta">Sign in to rank these.</p>';
		else if (!me.name) h += '<p class="meta">To rank these, first choose the name others see, in the vote section at the foot of this page.</p>';
		else if (open) {
			h += '<p class="meta">Drag them into your order, most likely first (or use the arrow keys on a grip). You are counted as ' + (poll.myRole === 'owner' ? 'an owner (the class)' : 'a viewer') + '. ' + (Array.isArray(poll.myChoice) ? 'Your saved order is shown; change it any time.' : 'It starts in the write-up\'s order.') + '</p>';
			h += '<ol class="rk" data-sort>' + order.map((c, i) => '<li data-c="' + esc(c) + '"><button type="button" class="grip" aria-label="Reason ' + (i + 1) + ' of ' + order.length + ': ' + esc(label(c).replace(/<[^>]+>/g, '')) + '. Arrow keys move it." aria-describedby="rkhelp"><span aria-hidden="true">⠿</span></button><span class="rkl">' + label(c) + '</span><span class="rkb"><button type="button" class="btn" data-up="' + i + '"' + (i ? '' : ' disabled') + ' aria-label="Move up">▲</button><button type="button" class="btn" data-down="' + i + '"' + (i < order.length - 1 ? '' : ' disabled') + ' aria-label="Move down">▼</button></span></li>').join('') + '</ol><p class="vh" id="rkhelp">Up and down arrow keys move the reason; Home and End move it to the top or the bottom.</p><p class="vh" aria-live="assertive" id="rklive"></p>';
			h += '<details class="rkother"><summary>Other: add a reason of your own</summary><label>Short title <input type="text" id="rkot" maxlength="60" placeholder="for example Too little light"></label><label>More detail (optional) <textarea id="rkox" maxlength="600" rows="2"></textarea></label><p class="meta">It goes at the end of your order when you save; move it up afterwards.</p></details>';
			h += '<div class="row"><button type="button" class="btn pri" id="rksave">' + (Array.isArray(poll.myChoice) ? 'Save my new order' : 'Save my order') + '</button><span class="meta" id="rkmsg" aria-live="polite"></span></div>';
		}
		h += '<h4 class="rkh">Totals so far</h4>' + results();
		box.innerHTML = h;
		const ol = box.querySelector('ol[data-sort]');
		if (ol) sortable(ol, (from, to, how) => { order = window.DSP_LIB.moveItem(order, from, to); dirty = true; render(); const g = box.querySelectorAll('.rk .grip')[to]; if (g && how === 'key') g.focus(); const lv = box.querySelector('#rklive'); if (lv) lv.textContent = 'Moved to position ' + (to + 1) + ' of ' + order.length + '.'; });
		box.querySelectorAll('[data-up]').forEach((b) => b.onclick = () => move(+b.dataset.up, -1));
		box.querySelectorAll('[data-down]').forEach((b) => b.onclick = () => move(+b.dataset.down, 1));
		const s = box.querySelector('#rksave'); if (s) s.onclick = save;
	}
	function move(i, d) {
		const j = i + d; if (j < 0 || j >= order.length) return;
		[order[i], order[j]] = [order[j], order[i]]; dirty = true; render();
		const b = box.querySelector('[data-' + (d < 0 ? 'up' : 'down') + '="' + j + '"]') || box.querySelector('[data-' + (d < 0 ? 'down' : 'up') + '="' + j + '"]'); if (b) b.focus();
	}
	async function save() {
		const msg = box.querySelector('#rkmsg'), t = box.querySelector('#rkot'), x = box.querySelector('#rkox');
		const body = { poll: poll.id, ranking: order };
		if (t && t.value.trim()) { if (t.value.trim().length < 3) { msg.textContent = 'Give your reason a short title (3 to 60 characters).'; return; } body.other = { title: t.value.trim(), text: x.value }; }
		box.querySelector('#rksave').disabled = true;
		try { poll = (await D.call('vote', { method: 'POST', body })).poll; order = null; dirty = false; render(); box.querySelector('#rkmsg').textContent = 'Saved.'; }
		catch (e) { msg.textContent = e.message; box.querySelector('#rksave').disabled = false; }
	}
	async function load() {
		try { poll = (await D.call('poll?' + D.q({ exp: R.exp, owner: R.owner, kind: 'rank' }))).poll; } catch (e) { poll = null; }
	}

	// Drag to reorder, with a mouse, a finger or a pen: press on a row (with a finger, on its grip ⠿, so the page still
	// scrolls) and drag it up or down; the others make room. On a grip, the arrow keys move it one place (Home, End: to the
	// top or bottom). done(from, to, 'drag' | 'key') gets the move once it is made.
	function sortable(ol, done) {
		const L = window.DSP_LIB;
		ol.querySelectorAll(':scope > li').forEach((li, i0) => {
			const grip = li.querySelector('.grip');
			if (grip) grip.addEventListener('keydown', (e) => {
				const i = [...ol.children].indexOf(li), n = ol.children.length;
				const to = e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowDown' ? i + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null;
				if (to === null) return;
				e.preventDefault();
				if (to >= 0 && to < n && to !== i) done(i, to, 'key');
			});
			li.addEventListener('pointerdown', (e) => {
				if (e.button !== 0) return;
				const onGrip = !!e.target.closest('.grip');
				if (e.pointerType !== 'mouse' && !onGrip) return; // a finger elsewhere on the row scrolls the page
				if (!onGrip && e.target.closest('button, a, input, textarea, select, label, summary')) return;
				e.preventDefault();
				const from = [...ol.children].indexOf(li), y0 = e.clientY;
				const others = [...ol.children].filter((x) => x !== li);
				// Where everything sits before the drag (page coordinates), so moving rows and scrolling cannot confuse it.
				const sy0 = scrollY, r0 = li.getBoundingClientRect(), gap = parseFloat(getComputedStyle(ol).rowGap) || 0;
				const mids0 = others.map((x) => { const r = x.getBoundingClientRect(); return r.top + sy0 + r.height / 2; });
				let to = from;
				li.classList.add('dragging'); ol.classList.add('sorting');
				li.setPointerCapture(e.pointerId);
				const move = (ev) => {
					const dy = ev.clientY - y0 + (scrollY - sy0);
					li.style.transform = 'translateY(' + dy + 'px)';
					to = L.dropIndex(mids0, r0.top + sy0 + r0.height / 2 + dy);
					others.forEach((x, j) => { const shift = j >= to && j < from ? r0.height + gap : j < to && j >= from ? -(r0.height + gap) : 0; x.style.transform = shift ? 'translateY(' + shift + 'px)' : ''; });
					// Near the top or bottom of the screen, scroll so a long list can be dragged end to end.
					if (ev.clientY < 60) scrollBy(0, -12); else if (ev.clientY > innerHeight - 60) scrollBy(0, 12);
				};
				const stop = (ev) => {
					li.removeEventListener('pointermove', move); li.removeEventListener('pointerup', stop); li.removeEventListener('pointercancel', stop);
					[li, ...others].forEach((x) => { x.style.transform = ''; }); li.classList.remove('dragging'); ol.classList.remove('sorting');
					if (ev.type === 'pointerup' && to !== from) done(from, to, 'drag');
				};
				li.addEventListener('pointermove', move); li.addEventListener('pointerup', stop); li.addEventListener('pointercancel', stop);
			});
		});
	}
	window.DSP_SORT = sortable;

	window.DSP_RANK = {
		async mount(el) {
			box = el || null;
			if (!box) return;
			box.hidden = true;
			loading = loading || (async () => { me = await D.me; if (!me.error) await load(); })();
			await loading;
			render();
		},
	};
	setInterval(async () => {
		if (!box || !box.isConnected || dirty || box.querySelector('.dragging') || document.visibilityState !== 'visible' || (document.activeElement && box.contains(document.activeElement) && /input|textarea/i.test(document.activeElement.tagName))) return;
		const before = JSON.stringify(poll); await load(); if (JSON.stringify(poll) !== before) { order = null; render(); }
	}, 30000);

	const css = `
.rankbox{background:var(--paper);border:1px solid var(--rule);border-radius:8px;padding:6px 16px 12px;margin:18px 0}
.rankbox h3{margin:14px 0 6px}
.rankbox h4{margin:14px 0 6px;font-size:16px}
.rk{padding-left:1.6em;margin:8px 0;display:grid;gap:6px}
.rk{list-style:none;padding-left:0;counter-reset:rk}
.rk li{counter-increment:rk;display:flex;align-items:center;gap:8px;background:var(--bg);border:1px solid var(--rule);border-radius:6px;padding:4px 6px;cursor:grab;user-select:none;-webkit-user-select:none;position:relative;transition:transform .15s}
.rk li::before{content:counter(rk);min-width:1.4em;text-align:right;color:var(--ink2);font-variant-numeric:tabular-nums;font-size:14px}
.rk.sorting li{transition:transform .15s}
.rk li.dragging{transition:none;z-index:3;box-shadow:0 6px 18px rgba(0,0,0,.25);border-color:var(--pru);cursor:grabbing}
.rk .grip{flex:none;touch-action:none;cursor:grab;border:0;background:none;color:var(--ink2);font-size:20px;line-height:1;padding:6px 4px;min-width:32px;min-height:36px;border-radius:4px}
.rk .grip:focus-visible{outline:2px solid var(--pru);outline-offset:1px}
.rkl{flex:1 1 auto;font-size:15px;line-height:1.35}
.rkb{display:flex;gap:4px;flex:none}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);margin:0}
@media (prefers-reduced-motion:reduce){.rk li,.rk.sorting li{transition:none}}
.rkb .btn{padding:0 7px;font-size:11px;min-height:28px;opacity:.75}
.rkb .btn:disabled{opacity:.35;cursor:default}
.rkother{margin:8px 0;font-size:15px}
.rkother label{display:grid;gap:4px;font-size:14px;color:var(--ink2);margin:6px 0}
.rkother input,.rkother textarea{font:inherit;font-size:15px;color:var(--ink);background:var(--bg);border:1px solid var(--rule);border-radius:4px;padding:6px 8px;width:100%}
.rkgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}
.rkres{padding-left:1.4em;margin:0;display:grid;gap:6px;font-size:14px}
.rkres .rl{display:flex;justify-content:space-between;gap:10px}
.rkres .rl b{white-space:nowrap;font-variant-numeric:tabular-nums}
.rkres .rb{height:7px;background:var(--rule);border-radius:4px;overflow:hidden}
.rkres .rb span{display:block;height:100%;background:var(--pru)}
.rkcol[data-role=viewer] .rb span{background:var(--s90)}
.rkclosed{color:var(--car);font-size:15px}`;
	const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
})();
