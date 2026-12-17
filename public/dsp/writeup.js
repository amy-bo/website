// amybo.org DSP write-up page: /DSP/<EXPERIMENT>/<Name> is that person's write-up, /DSP/<EXPERIMENT>/<Name>/<detail> one of
// its detail pages. A write-up is one short narrative of hypothesis, test, result and conclusion cycles; every step can
// link to a detail page, a chart (a saved view of the explorer, /dsp/, shown live) or a picture. "Customise view" copies
// it (or starts a blank one) as the reader's own, editable, saved at /DSP/<EXPERIMENT>/<their name>.
(() => {
	'use strict';
	const D = window.DSP, L = window.DSP_LIB, R = window.DSP_ROUTE || { exp: 'glas26dec', owner: null, detail: null };
	const esc = D.esc;
	const $ = (id) => document.getElementById(id);
	let me = null, owner = null, ownerName = '', viewName = null, wu = null, docs = [], views = [], editing = null, comp = null;
	const key = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
	const sameExp = (w) => (w.exp || 'glas26dec') === R.exp;
	const base = () => '/DSP/' + R.exp.toUpperCase() + '/' + encodeURIComponent(viewName || ownerName || R.owner || '');

	// ---------- a small, safe Markdown ----------
	// Everything is escaped first; only these forms make markup: **bold**, *italic*, `code`, [text](target) with target
	// detail:<slug>, data:<hash>, media:<file>, https://…; blocks: ## heading, - list, | table |, ``` code ```, > question,
	// ![alt](media:<file> "caption"), {{chart <viewId> "caption"}}, {{video <file> "caption"}}, {{frames a.jpg b.jpg "caption"}}.
	// {{rank}} on a line of its own: the owner's ranking (rank.js), if they have one.
	const media = (f) => '/api/dsp/media/' + encodeURIComponent(f);
	function href(t) {
		if (t.startsWith('detail:')) return base() + '/' + t.slice(7).replace(/[^a-z0-9-]/g, '');
		if (t.startsWith('data:')) return '/dsp/explorer#' + t.slice(5).replace(/[^a-z0-9-]/gi, '');
		if (t.startsWith('media:')) return media(t.slice(6));
		if (/^#[a-z0-9-]{1,40}$/i.test(t)) return t;
		if (/^https:\/\/[^\s"'<>]+$/.test(t)) return t;
		return null;
	}
	function inline(s) {
		let h = esc(s);
		h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
		h = h.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>');
		h = h.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, t) => {
			const u = href(t.replace(/&amp;/g, '&')); if (!u) return text;
			const ext = /^https:/.test(u) || u.startsWith('/api/dsp/media/');
			return '<a href="' + esc(u) + '"' + (ext ? ' target="_blank" rel="noopener"' : '') + '>' + text + '</a>';
		});
		return h;
	}
	function md(src) {
		const out = [], lines = String(src || '').replace(/\r/g, '').split('\n');
		let i = 0, para = [];
		const flush = () => { if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; } };
		while (i < lines.length) {
			const l = lines[i];
			let m;
			if (!l.trim()) { flush(); i++; continue; }
			if (l.startsWith('```')) { flush(); const buf = []; i++; while (i < lines.length && !lines[i].startsWith('```')) buf.push(lines[i++]); i++; out.push('<pre><code>' + esc(buf.join('\n')) + '</code></pre>'); continue; }
			if ((m = /^(#{2,3}) (.+)$/.exec(l))) { flush(); out.push('<h' + m[1].length + '>' + inline(m[2]) + '</h' + m[1].length + '>'); i++; continue; }
			if (/^- /.test(l)) { flush(); const items = []; while (i < lines.length && /^- /.test(lines[i])) items.push('<li>' + inline(lines[i++].slice(2)) + '</li>'); out.push('<ul>' + items.join('') + '</ul>'); continue; }
			if (/^> /.test(l)) { flush(); const buf = []; while (i < lines.length && /^> /.test(lines[i])) buf.push(lines[i++].slice(2)); out.push('<div class="q">' + inline(buf.join(' ')) + '</div>'); continue; }
			if (/^\|/.test(l)) { flush(); const rows = []; while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]); out.push(table(rows)); continue; }
			if ((m = /^!\[([^\]]*)\]\(media:([a-z0-9._-]+)(?: "([^"]*)")?\)$/.exec(l))) { flush(); out.push(picture(m[2], m[1], m[3])); i++; continue; }
			if (/^\{\{rank\}\}$/.test(l.trim())) { flush(); out.push('<div class="rankbox" data-rank hidden></div>'); i++; continue; }
			if (/^\{\{summary\}\}$/.test(l.trim())) { flush(); out.push('<div class="dblock" data-kind="summary"><p class="meta">Reading the experiment\'s data…</p></div>'); i++; continue; }
			if ((m = /^\{\{log([^"}]*?)(?: "([^"]*)")?\}\}$/.exec(l.trim()))) { flush(); out.push('<figure class="logfig"><div class="dblock" data-kind="log" data-spec="' + esc(m[1].trim()) + '"><p class="meta">Reading the experiment log…</p></div>' + (m[2] ? '<figcaption>' + inline(m[2]) + '</figcaption>' : '') + '</figure>'); i++; continue; }
			if ((m = /^\{\{(chart|video|frames) ([^"}]+?)(?: "([^"]*)")?\}\}$/.exec(l))) { flush(); out.push(block(m[1], m[2].trim().split(/\s+/), m[3] || '')); i++; continue; }
			para.push(l.trim()); i++;
		}
		flush();
		return out.join('');
	}
	function table(rows) {
		const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
		const body = rows.filter((r) => !/^\|[\s:|-]+\|$/.test(r));
		const [head, ...rest] = body;
		return '<table><thead><tr>' + cells(head).map((c) => '<th>' + inline(c) + '</th>').join('') + '</tr></thead><tbody>' + rest.map((r) => '<tr>' + cells(r).map((c) => '<td>' + inline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
	}
	function block(kind, args, caption) {
		const cap = caption ? '<figcaption>' + inline(caption) + '</figcaption>' : '';
		if (kind === 'chart') {
			// {{chart all}}: every data line of this experiment, with the chart's own controls (the starting page's chart).
			if (args[0] === 'all') return '<figure class="chartfig"><iframe class="chart" loading="lazy" title="All the data of ' + esc(R.exp.toUpperCase()) + '" src="/dsp/explorer?embed=1&amp;controls=1#e-' + esc(R.exp) + '" style="height:900px"></iframe>' + cap + '<div class="meta"><a href="/dsp/explorer#e-' + esc(R.exp) + '">Open it full size, with the log and notes</a></div></figure>';
			const id = (args[0] || '').replace(/[^a-z0-9]/gi, '');
			const v = views.find((v) => v.id === id);
			return '<figure class="chartfig"><iframe class="chart" loading="lazy" title="' + esc(v ? v.name : 'Chart') + '" src="/dsp/explorer?embed=1#' + id + '"></iframe>' + cap + '<div class="meta"><a href="/dsp/explorer#' + id + '">Open this chart with every control</a></div></figure>';
		}
		if (kind === 'video') { const f = (args[0] || '').replace(/[^a-z0-9._-]/gi, ''); return '<figure><video controls preload="metadata" playsinline src="' + media(f) + '"></video>' + cap + '</figure>'; }
		const imgs = args.filter((f) => /^[a-z0-9._-]+$/i.test(f)).map((f) => '<a href="' + media(f) + '" target="_blank" rel="noopener"><img src="' + media(f) + '" alt="' + esc(f.replace(/[-_.]/g, ' ')) + '" loading="lazy"></a>').join('');
		return '<figure><div class="frames">' + imgs + '</div>' + cap + '</figure>';
	}

	// A picture. If a model page of the same name is in the media (od-geometry.png and od-geometry.html), the picture opens
	// that interactive model in place, in a sandbox, with a link to open it in a tab of its own.
	let mediaFiles = null;
	function picture(f, alt, caption) {
		const cap = caption ? '<figcaption>' + inline(caption) + '</figcaption>' : '';
		const model = f.replace(/\.[a-z0-9]+$/i, '.html');
		if (model !== f && (mediaFiles || []).some((x) => x.name === model)) {
			return '<figure class="model"><div class="mwrap"><img src="' + media(f) + '" alt="' + esc(alt) + '" loading="lazy"><button type="button" class="mbtn" data-model="' + esc(model) + '"><span aria-hidden="true">⟲</span> Look round the 3D model</button></div>' + cap +
				'<div class="meta"><a href="' + media(model) + '" target="_blank" rel="noopener">Open the 3D model in a new tab</a></div></figure>';
		}
		return '<figure><a href="' + media(f) + '" target="_blank" rel="noopener"><img src="' + media(f) + '" alt="' + esc(alt) + '" loading="lazy"></a>' + cap + '</figure>';
	}
	function wireModels(el) {
		el.querySelectorAll('.mwrap:not(.live)').forEach((wrap) => {
			const open = () => {
				const f = wrap.querySelector('.mbtn').dataset.model, keep = wrap.innerHTML;
				const frame = document.createElement('iframe');
				frame.className = 'modelframe'; frame.src = media(f); frame.title = '3D model: drag to look round, scroll or pinch to zoom';
				frame.setAttribute('sandbox', 'allow-scripts allow-popups'); frame.setAttribute('allow', 'fullscreen');
				const close = document.createElement('button');
				close.type = 'button'; close.className = 'btn mclose'; close.textContent = 'Close the model';
				wrap.innerHTML = ''; wrap.classList.add('live'); wrap.append(frame, close);
				close.onclick = () => { wrap.classList.remove('live'); wrap.innerHTML = keep; wireModels(wrap.parentNode); wrap.querySelector('.mbtn').focus(); };
				frame.focus();
			};
			wrap.querySelector('.mbtn').addEventListener('click', open);
			wrap.querySelector('img').addEventListener('click', open);
		});
	}

	// Lighter reading: a section leads with its figure; a cycle shows its hypothesis and conclusion, with the test and the
	// result one click away; a text section shows its first sentence or two, lists of bold points as points to open, and the
	// rest under More. Nothing is cut: every word is still on the page. Key numbers (keys: "value | what it is" per line) sit
	// as small callouts under the figure.
	function keysHtml(k) {
		const rows = String(k || '').split('\n').map((x) => x.split('|').map((y) => y.trim())).filter((x) => x[0]);
		return rows.length ? '<div class="kpis">' + rows.map(([v, what]) => '<div><b>' + inline(v) + '</b>' + (what ? '<span>' + inline(what) + '</span>' : '') + '</div>').join('') + '</div>' : '';
	}
	function fold(src) {
		const text = String(src || '').replace(/\r/g, '').trim();
		if (text.length < 320 || /```/.test(text)) return md(text);
		let vis = '', hid = '';
		text.split(/\n{2,}/).forEach((c, i) => {
			const t = c.trim(); if (!t) return;
			const lines = t.split('\n');
			if (lines.every((l) => /^\{\{|^!\[/.test(l.trim()))) { vis += md(t); return; } // figures, charts, the ranking
			// Only when the bold leads tell the points apart ("2. Terminate", "3. Terminate" would not).
			const heads = lines.map((l) => (/^- /.test(l) && L.boldLead(l.slice(2)) || { head: null }).head);
			if (heads.every(Boolean) && new Set(heads.map((h) => h.replace(/^[\d.\s]+/, '').toLowerCase())).size === heads.length) {
				vis += '<ul class="fold">' + lines.map((l) => { const b = L.boldLead(l.slice(2)); return '<li>' + (b.rest ? '<details><summary>' + inline('**' + b.head + '**') + '</summary><div>' + inline(b.rest) + '</div></details>' : inline('**' + b.head + '**')) + '</li>'; }).join('') + '</ul>';
				return;
			}
			if (i === 0 && !/^[-|>#!{]/.test(t)) { const r = L.splitLead(t.replace(/\n/g, ' ')); vis += '<p>' + inline(r.lead) + '</p>'; if (r.rest) hid += '<p>' + inline(r.rest) + '</p>'; return; }
			if (!vis) { vis += md(t); return; }
			hid += md(t);
		});
		return vis + (hid ? '<details class="more"><summary>More</summary>' + hid + '</details>' : '');
	}

	// The experiment's own data, for {{summary}} and {{log …}}: loaded once, when a page first needs it.
	let dataP = null;
	function expData() {
		dataP = dataP || Promise.all([D.call('data/exp/' + R.exp + '.json'), D.call('data/index.json').catch(() => null)]).then(([d, idx]) => ({ D: d, meta: idx && (idx.experiments || []).find((e) => e.slug === R.exp) }));
		return dataP;
	}
	const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	const when = (iso) => { if (!iso) return '–'; const d = new Date(iso); return d.getUTCDate() + ' ' + MON[d.getUTCMonth()] + ' ' + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
	const num = (v, p) => (v == null ? '–' : (+v).toLocaleString('en-GB', { maximumFractionDigits: p == null ? 0 : p }));
	const hrs = (t) => (t / 3600).toFixed(2);
	function summaryHtml(D0, meta) {
		const s = L.summarise(D0, meta);
		const k = [
			[num(s.hours, 0) + ' h', 'of OD readings, ' + when(s.firstOD) + ' to ' + when(s.lastOD) + ' UTC'],
			[num(s.readings), 'OD readings at ' + s.angles.map((a) => a + '°').join(', ') + (s.every ? ', every ' + num(s.every, 1) + ' s' : '')],
			[s.odStart != null && s.odEnd != null ? s.odStart.toPrecision(3) + ' → ' + s.odEnd.toPrecision(3) : '–', 'OD ' + s.angle + '°, median of the first and of the last 30 min of readings'],
			[s.tempMedian != null ? num(s.tempMedian, 1) + ' °C' : '–', 'temperature, median' + (s.tempMin != null ? ' (' + num(s.tempMin, 1) + ' to ' + num(s.tempMax, 1) + ')' : '')],
		];
		if (s.grLast != null) k.push([num(s.grLast, 3) + ' /h', 'growth rate, the Pioreactor\'s estimate, last hour']);
		if (s.electrolysis) k.push([num(s.electrolysis), 'electrolysis ON phases at ' + s.powers.map((p) => p + ' %').join(', ') + (s.onLen ? '; ' + num(s.onLen) + ' s on, ' + num(s.offLen) + ' s off' : '')]);
		if (s.sparges) k.push([num(s.sparges), 'CO₂ sparges' + (s.spargeLen ? ', ' + num(s.spargeLen) + ' s each' : '')]);
		let h = '<div class="kpis">' + k.map(([v, w]) => '<div><b>' + esc(v) + '</b><span>' + esc(w) + '</span></div>').join('') + '</div>';
		h += '<p class="meta">' + esc(s.name) + ' on ' + esc(s.unit) + (s.created ? ', created in the Pioreactor software ' + esc(when(s.created)) + ' UTC' : '') + '. ' + (s.jobs.length ? 'Jobs run: ' + esc(s.jobs.map((j) => j.replace(/_/g, ' ')).join(', ')) + '. ' : '') + s.logEntries + ' log entries' + (s.faults ? ', ' + s.faults + ' of them faults the Pioreactor reported' : '') + '.</p>';
		if (s.settings.length) h += '<h3 class="sh">Settings and automations, from the Pioreactor log</h3>' + logTable(s.settings, false);
		return h;
	}
	function logTable(rows, withCat, cats) {
		const label = (c) => { const x = (cats || []).find((x) => x.key === c); return x ? x.label : c; };
		return '<div class="scroll"><table class="logt"><thead><tr><th>UTC</th><th>Hours</th>' + (withCat ? '<th>Kind</th>' : '') + '<th>Entry</th></tr></thead><tbody>' +
			rows.slice(0, 300).map((e) => '<tr><td class="t">' + esc(when(e.iso)) + '</td><td class="t">' + esc(hrs(e.t)) + '</td>' + (withCat ? '<td class="t"><span class="ln ' + esc(e.cat) + '"></span> ' + esc(label(e.cat)) + '</td>' : '') + '<td>' + esc(e.msg) + '</td></tr>').join('') + '</tbody></table></div>' +
			(rows.length > 300 ? '<p class="meta">The first 300 of ' + rows.length + ' entries.</p>' : '');
	}
	function logHtml(D0, spec) {
		const rows = L.filterLog(D0.log, spec), cats = D0.categories || [];
		const what = [spec.cats.length ? spec.cats.map((c) => { const x = cats.find((x) => x.key === c); return x ? x.label : c; }).join(', ') : 'Every kind of entry',
			spec.from != null || spec.to != null ? (spec.from ?? 0) + ' to ' + (spec.to != null ? spec.to + ' h' : 'the end') : '',
			spec.has ? 'containing "' + spec.has + '"' : ''].filter(Boolean).join(' · ');
		return '<p class="meta">' + esc(what) + ': ' + rows.length + (rows.length === 1 ? ' entry' : ' entries') + '.</p>' + (rows.length ? logTable(rows, true, cats) : '');
	}
	async function fillData(el) {
		const blocks = [...(el || document).querySelectorAll('.dblock:not([data-done])')];
		if (!blocks.length) return;
		let got;
		try { got = await expData(); } catch (e) { blocks.forEach((b) => { b.innerHTML = '<p class="meta">The experiment\'s data could not be loaded: ' + esc(e.message) + '</p>'; }); return; }
		for (const b of blocks) {
			b.dataset.done = '1';
			b.innerHTML = b.dataset.kind === 'summary' ? summaryHtml(got.D, got.meta) : logHtml(got.D, L.parseLogSpec(b.dataset.spec));
		}
	}
	// A framed chart says how tall it is (zoom.js); the frame takes that height.
	addEventListener('message', (e) => {
		if (e.origin !== location.origin || !e.data || typeof e.data.dspEmbedHeight !== 'number') return;
		for (const f of document.querySelectorAll('iframe.chart')) if (f.contentWindow === e.source) f.style.height = Math.max(180, Math.min(2600, e.data.dspEmbedHeight + 2)) + 'px';
	});


	// ---------- reading ----------
	function find() {
		const mine = docs.find((d) => d.id === owner);
		const items = (mine && mine.data.items) || [];
		// A person's own write-up has no view name; a saved view (/DSP/<EXPERIMENT>/<view name>) has one.
		if (viewName) return items.find((w) => sameExp(w) && w.view && key(w.view) === key(viewName)) || null;
		return items.find((w) => sameExp(w) && !w.view) || null;
	}
	/** The starting page, /DSP/<EXPERIMENT>: the experiment's own data and one chart with every line, nothing else. */
	function startDoc() {
		return { id: 'start', exp: R.exp, start: true, title: (me.exp || R.exp.toUpperCase()), abstract: '', sections: [
			{ id: 'summary', kind: 'text', title: 'What the Pioreactor recorded', body: '{{summary}}', fig: '' },
			{ id: 'data', kind: 'text', title: 'All the data', body: '', fig: '{{chart all}}' },
		], details: {} };
	}
	function render() {
		const main = $('main');
		if (!wu) {
			main.innerHTML = '<h1>No write-up yet</h1><p>' + esc(ownerName || R.owner || 'This person') + ' has not written up ' + esc(R.exp.toUpperCase()) + ' yet.</p><p><a class="btn" href="/dsp/explorer#e-' + esc(R.exp) + '">Show all data</a></p>';
			return;
		}
		document.title = wu.title + ' · AMYBO DSP';
		const by = wu.start ? '<p class="byline">The experiment\'s own data, as its Pioreactor recorded it. Add log entries, notes and charts, then save the page as a view of your own.</p>' : '<p class="byline">' + (wu.view ? 'A view by ' : '') + esc(ownerName) + (wu.draft ? ' <span class="badge">Draft</span>' : '') + (wu.forkedFrom ? ' · based on ' + esc(wu.forkedFrom.title) + ' by ' + esc(wu.forkedFrom.by) : '') + (wu.updated ? ' · ' + esc(new Date(wu.updated).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })) : '') + '</p>';
		if (R.detail) {
			const d = (wu.details || {})[R.detail];
			main.innerHTML = '<p class="crumb"><a href="' + base() + '">Back to the write-up: ' + esc(wu.title) + '</a></p>' + (d ? '<h1>' + esc(d.title) + '</h1>' + by + md(d.body) : '<h1>Not found</h1><p>This write-up has no page called ' + esc(R.detail) + '.</p>') + '<p class="crumb" style="margin-top:28px"><a href="' + base() + '">Back to the write-up</a></p>';
			return;
		}
		let h = '<h1>' + esc(wu.title) + '</h1>' + by + (wu.abstract ? '<div class="abstract">' + md(wu.abstract) + '</div>' : '');
		for (const s of wu.sections || []) h += sectionHtml(s);
		if (wu.start) h += '<div id="addbar" class="addbar"></div>';
		h += '<p class="more" style="margin-top:32px">Every reading, the full experiment log and the automatic write-up: <a href="/dsp/explorer#e-' + esc(R.exp) + '">Show all data</a>.' + (wu.details && Object.keys(wu.details).length ? ' Detail pages: ' + Object.entries(wu.details).map(([k, d]) => '<a href="' + base() + '/' + esc(k) + '">' + esc(d.title) + '</a>').join(', ') + '.' : '') + '</p>';
		main.innerHTML = h;
		after(main);
		if (window.DSP_RANK) window.DSP_RANK.mount(main.querySelector('[data-rank]'));
		if (wu.start) addBar();
	}
	function sectionHtml(s) {
		let h = '<section' + (/^[a-z0-9-]{1,40}$/i.test(s.id || '') ? ' id="' + s.id + '"' : '') + ' class="' + (s.kind === 'cycle' ? 'cycle' : 'text') + '"><h2>' + inline(s.title || '') + '</h2>';
		if (s.fig) h += md(s.fig);
		h += keysHtml(s.keys);
		if (s.kind === 'cycle') {
			const dl = (list) => '<dl>' + list.filter(([k]) => s[k]).map(([k, label]) => '<dt>' + label + '</dt><dd>' + md(s[k]) + '</dd>').join('') + '</dl>';
			h += dl([['h', 'Hypothesis'], ['c', 'Conclusion']]);
			if (s.t || s.r) h += '<details class="more"><summary>' + (s.t && s.r ? 'The test and the result' : s.t ? 'The test' : 'The result') + '</summary>' + dl([['t', 'Test'], ['r', 'Result']]) + '</details>';
		} else h += fold(s.body);
		return h + '</section>';
	}
	/** After any part of the page is drawn: data blocks, model buttons, and open whatever a link points into. */
	function after(el) {
		fillData(el); wireModels(el);
		if (location.hash) { const t = document.getElementById(location.hash.slice(1)); if (t) { let d = t.closest('details'); while (d) { d.open = true; d = d.parentElement && d.parentElement.closest('details'); } } }
	}

	// ---------- editing ----------
	// The owner edits everything here: title, summary, Draft, every section (cycles and text, with their figures), every
	// detail page, and their vote and ranking (questions, text, options). Each text box shows a live preview under it.
	// Saving keeps the previous copy as a version (History: restore any of them). Export downloads the whole story as
	// JSON and Markdown. A copy of unsaved edits is kept in this browser, so closing the tab loses nothing.
	const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
	let polls = [], dirty = false;
	const draftKey = () => 'dsp-edit-' + R.exp + '-' + (me && me.id);
	function blank() {
		return { id: 'w' + uid(), exp: R.exp, title: 'My reading of ' + R.exp.toUpperCase(), draft: true, abstract: 'One or two sentences: what you think happened.', sections: [{ id: uid(), kind: 'cycle', title: 'First question', h: '', t: '', r: '', c: '', fig: '' }], details: {} };
	}
	function myDoc() { const d = docs.find((d) => d.id === me.id); return d ? JSON.parse(JSON.stringify(d.data.items || [])) : []; }
	async function save(w) {
		// One write-up per person per experiment, and any number of named views beside it (one per name).
		const items = myDoc().filter((x) => x.id !== w.id && !((x.exp || 'glas26dec') === w.exp && (w.view ? x.view && key(x.view) === key(w.view) : !x.view)));
		w.updated = new Date().toISOString();
		items.push(w);
		await D.call('docs/writeups/' + encodeURIComponent(me.id), { method: 'PUT', body: { items } });
	}
	async function loadPolls() {
		polls = [];
		for (const kind of ['pick', 'rank']) {
			try { const p = (await D.call('poll?' + D.q({ exp: R.exp, owner: ownerName || R.owner, kind }))).poll; if (p && p.canManage) polls.push(JSON.parse(JSON.stringify(p))); } catch (e) {}
		}
	}
	async function startEdit(fromScratch) {
		if (!me.name) { alert('Choose the name others see first: it is in the vote section at the foot of any write-up, or ask the organiser.'); return; }
		const own = owner === me.id && wu;
		let w;
		if (own && !fromScratch) w = JSON.parse(JSON.stringify(wu));
		else if (fromScratch || !wu) w = blank();
		else { w = JSON.parse(JSON.stringify(wu)); w.id = 'w' + uid(); w.draft = true; w.title = wu.title; w.forkedFrom = { by: ownerName, title: wu.title, at: wu.updated || '' }; }
		if (own && !fromScratch) await loadPolls(); else polls = [];
		await loadMedia();
		const kept = own && !fromScratch ? localStorage.getItem(draftKey()) : null;
		if (kept) {
			try { const k = JSON.parse(kept); if (k && k.w && confirm('You have unsaved edits from ' + new Date(k.at).toLocaleString('en-GB') + '. Carry on with them? (Cancel drops them.)')) { w = k.w; if (k.polls) polls = k.polls; dirty = true; } else localStorage.removeItem(draftKey()); } catch (e) { localStorage.removeItem(draftKey()); }
		}
		editing = w; renderEditor();
		const target = R.detail ? document.querySelector('.ed[data-d="' + R.detail + '"]') : null;
		if (target) target.scrollIntoView(); else scrollTo(0, 0);
	}

	// Figures: a chart (saved view), a picture, a clip or build frames, as one Markdown line.
	function figTools(k) {
		return '<div class="row figtools"><select data-ins="chart" data-for="' + k + '" style="width:auto"><option value="">Insert a chart…</option>' + views.map((v) => '<option value="' + esc(v.id) + '">' + esc(v.name) + ' (' + esc(v.by) + ')</option>').join('') + '</select>' +
			'<select data-ins="media" data-for="' + k + '" style="width:auto"><option value="">Insert a picture or clip…</option>' + (mediaFiles || []).map((f) => '<option value="' + esc(f.name) + '">' + esc(f.name) + '</option>').join('') + '</select>' +
			(me.admin ? '<label class="btn up">Upload…<input type="file" data-up="' + k + '" accept=".jpg,.jpeg,.png,.webp,.mp4,.webm,.mov,.html" hidden></label>' : '') + '</div>';
	}
	const ta = (attrs, value, rows, label, fig) => '<label>' + label + ' <textarea ' + attrs + ' rows="' + rows + '">' + esc(value || '') + '</textarea></label>' + (fig ? figTools(fig) : '') + '<div class="pv" aria-label="Preview of ' + esc(label) + '">' + md(value || '') + '</div>';
	function renderEditor() {
		const w = editing, main = $('main');
		const own = owner === me.id && !!wu;
		const mineExisting = myDoc().find((x) => sameExp(x) && !x.view);
		document.body.classList.add('editing');
		let h = '<div class="edbar"><b>' + (own ? 'Editing your write-up' : 'Customise: your own write-up') + '</b><span class="meta" id="estate">' + (dirty ? 'Unsaved changes' : 'No changes yet') + '</span><span class="row" style="margin:0">' +
			'<button type="button" class="btn pri" id="esave">Save</button>' + (own ? '<button type="button" class="btn" id="ehist">History</button>' : '') + '<button type="button" class="btn" id="eexport">Export</button><button type="button" class="btn" id="ecancel">Close</button></span></div><div id="hist" hidden></div>';
		h += '<p class="meta">' + (own ? 'Saved at <b>' + esc(base()) + '</b>. Every save keeps the previous copy: History restores any of them.' : 'Saved as yours at <b>' + esc('/DSP/' + R.exp.toUpperCase() + '/' + me.name) + '</b>. ' + (w.forkedFrom ? 'A copy of ' + esc(w.forkedFrom.by) + '\'s; theirs is not changed. ' : '') + (mineExisting && mineExisting.id !== w.id ? '<b>Saving replaces your current write-up of this experiment.</b> ' : '')) +
			' Text is Markdown: **bold**, *italic*, - lists, | tables |, [text](detail:page-name) for a detail page, [text](#s9) for a section, [text](https://…) for a web page. {{rank}} on its own line places your ranking. A preview is under every box.</p>';
		h += '<div class="ed"><label>Title <input id="et" maxlength="140" value="' + esc(w.title) + '"></label>' + ta('id="ea"', w.abstract, 3, 'Summary') + '<label class="chk"><input type="checkbox" id="ed"' + (w.draft ? ' checked' : '') + '> Draft (shown with a Draft badge)</label></div>';
		h += '<h2>Sections</h2>';
		(w.sections || []).forEach((s, i) => {
			h += '<div class="ed" data-i="' + i + '" id="ed-' + esc(s.id || i) + '"><div class="row"><b>Section ' + (i + 1) + '</b><select data-k="kind" style="width:auto"><option value="cycle"' + (s.kind === 'cycle' ? ' selected' : '') + '>Hypothesis, test, result, conclusion</option><option value="text"' + (s.kind !== 'cycle' ? ' selected' : '') + '>Text</option></select><button type="button" class="btn" data-a="up">Up</button><button type="button" class="btn" data-a="down">Down</button><button type="button" class="btn" data-a="dup">Duplicate</button><button type="button" class="btn" data-a="del">Delete</button></div>';
			h += '<label>Heading <input data-k="title" value="' + esc(s.title || '') + '"></label>';
			if (s.kind === 'cycle') for (const [k, l] of [['h', 'Hypothesis'], ['t', 'Test'], ['r', 'Result'], ['c', 'Conclusion']]) h += ta('data-k="' + k + '"', s[k], 3, l);
			else h += ta('data-k="body"', s.body, 6, 'Text');
			h += ta('data-k="fig"', s.fig, 2, 'Figure (shown first, under the heading)', 'fig');
			h += ta('data-k="keys"', s.keys, 1, 'Key numbers (optional): one per line, number | what it is, for example 10 % | fall in OD over 90 h');
			h += '<div class="row"><button type="button" class="btn" data-a="addc">Add a cycle below</button><button type="button" class="btn" data-a="addt">Add a text section below</button></div></div>';
		});
		h += '<div class="row"><button type="button" class="btn" id="eadd">Add a hypothesis cycle at the end</button><button type="button" class="btn" id="eaddt">Add a text section at the end</button></div>';
		const det = Object.entries(w.details || {});
		h += '<h2>Detail pages</h2><p class="meta">Each is its own page at ' + esc(base()) + '/<i>name</i>; link to it with [text](detail:name).</p>' + det.map(([k, d]) => '<div class="ed" data-d="' + esc(k) + '"><div class="row"><b>detail:' + esc(k) + '</b><a class="meta" href="' + esc(base() + '/' + k) + '" target="_blank" rel="noopener">open</a><button type="button" class="btn" data-a="ddel">Delete</button></div><label>Title <input data-dk="title" value="' + esc(d.title) + '"></label>' + ta('data-dk="body"', d.body, 10, 'Text', 'det') + '</div>').join('');
		h += '<div class="row"><input id="enew" placeholder="new-page-name" style="max-width:240px"><button type="button" class="btn" id="eaddd">Add a detail page</button></div>';
		if (polls.length) {
			h += '<h2>Your vote and ranking</h2><p class="meta">Removing an option removes the votes for it (and takes it out of everyone\'s ranking). Changing an option\'s wording keeps its votes.</p>';
			polls.forEach((p, pi) => {
				h += '<div class="ed" data-p="' + pi + '"><div class="row"><b>' + (p.kind === 'rank' ? 'Ranking' : 'Vote') + '</b><span class="meta">' + (p.kind === 'rank' ? 'placed with {{rank}} in a section' : 'at the foot of the page') + ' · ' + p.voters + ' ' + (p.voters === 1 ? 'person has' : 'people have') + ' answered</span></div>' +
					'<label>Question <input data-pk="question" value="' + esc(p.question) + '"></label>' + ta('data-pk="hypothesis"', p.hypothesis, 3, p.kind === 'rank' ? 'Text (not shown on the page)' : 'Text above the vote') +
					'<ol class="optl">' + p.options.map((o, oi) => '<li data-o="' + oi + '"><textarea data-ok="' + esc(o.key) + '" rows="2" aria-label="Option ' + (oi + 1) + '">' + esc(o.label) + '</textarea><span class="row" style="margin:2px 0"><button type="button" class="btn" data-oa="up">Up</button><button type="button" class="btn" data-oa="down">Down</button><button type="button" class="btn" data-oa="del">Delete</button></span></li>').join('') + '</ol>' +
					'<div class="row"><button type="button" class="btn" data-oa="add">Add an option</button></div></div>';
			});
		}
		h += '<div class="row" style="margin-top:22px"><button type="button" class="btn pri" id="esave2">Save</button>' + (own ? '' : '<button type="button" class="btn" id="eblank">Start blank instead</button>') + '<span class="meta" id="emsg" aria-live="polite"></span></div>';
		main.innerHTML = h;
		main.querySelectorAll('textarea[data-k=keys]').forEach((t) => { let n = t.closest('label').nextElementSibling; while (n && !n.classList.contains('pv')) n = n.nextElementSibling; if (n) n.innerHTML = keysHtml(t.value); });
		after(main);
		const box = $('decide'); if (box) box.hidden = true;
		wireEditor();
	}
	function collect() {
		const w = editing;
		w.title = $('et').value.trim() || 'Untitled'; w.abstract = $('ea').value; w.draft = $('ed').checked;
		document.querySelectorAll('.ed[data-i]').forEach((el) => {
			const s = w.sections[+el.dataset.i];
			el.querySelectorAll('[data-k]').forEach((f) => { const k = f.dataset.k; if (['title', 'h', 't', 'r', 'c', 'body', 'fig', 'keys'].includes(k)) s[k] = f.value; });
		});
		document.querySelectorAll('.ed[data-d]').forEach((el) => { const d = w.details[el.dataset.d]; d.title = el.querySelector('[data-dk=title]').value; d.body = el.querySelector('[data-dk=body]').value; });
		document.querySelectorAll('.ed[data-p]').forEach((el) => {
			const p = polls[+el.dataset.p];
			p.question = el.querySelector('[data-pk=question]').value; p.hypothesis = el.querySelector('[data-pk=hypothesis]').value;
			p.options = [...el.querySelectorAll('[data-ok]')].map((t) => ({ key: t.dataset.ok, label: t.value }));
		});
	}
	function changed() {
		dirty = true; const s = $('estate'); if (s) s.textContent = 'Unsaved changes (kept in this browser until you save)';
		clearTimeout(changed.t); changed.t = setTimeout(() => { collect(); try { localStorage.setItem(draftKey(), JSON.stringify({ at: Date.now(), w: editing, polls })); } catch (e) {} }, 800);
	}
	function insertAt(textarea, text) {
		const v = textarea.value, at = textarea.selectionStart ?? v.length;
		const before = v.slice(0, at), after = v.slice(at);
		textarea.value = before + (before && !before.endsWith('\n') ? '\n' : '') + text + (after.startsWith('\n') ? '' : '\n') + after;
		textarea.dispatchEvent(new Event('input', { bubbles: true }));
	}
	function mediaLine(f) {
		if (/\.(mp4|webm|mov)$/i.test(f)) return '{{video ' + f + ' "Caption"}}';
		if (/\.html$/i.test(f)) return '[Open ' + f + '](media:' + f + ')';
		return '![' + f.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]/g, ' ') + '](media:' + f + ' "Caption")';
	}
	function wireEditor() {
		const w = editing, main = $('main');
		// Live previews: text at once; figures (charts reload) when you leave the box.
		main.querySelectorAll('textarea').forEach((t) => {
			const pv = t.closest('label') && t.closest('label').nextElementSibling;
			const upd = () => { let n = t.closest('label').nextElementSibling; while (n && !n.classList.contains('pv')) n = n.nextElementSibling; if (n) { n.innerHTML = t.dataset.k === 'keys' ? keysHtml(t.value) : md(t.value); after(n); } };
			if (t.dataset.k === 'fig' || t.dataset.dk === 'body') { t.addEventListener('change', upd); t.addEventListener('input', () => { if (!/\{\{chart/.test(t.value)) upd(); }); }
			else if (pv) t.addEventListener('input', upd);
		});
		main.addEventListener('input', changed); main.addEventListener('change', changed);
		// Text boxes grow with their text (up to most of the screen).
		const grow = (t) => { t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight + 4, innerHeight * 0.7) + 'px'; };
		main.querySelectorAll('textarea').forEach((t) => { grow(t); t.addEventListener('input', () => grow(t)); });
		main.querySelectorAll('[data-ins]').forEach((sel) => sel.addEventListener('change', () => {
			if (!sel.value) return;
			const ed = sel.closest('.ed'), t = ed.querySelector(sel.dataset.for === 'fig' ? '[data-k=fig]' : '[data-dk=body]');
			insertAt(t, sel.dataset.ins === 'chart' ? '{{chart ' + sel.value + ' "' + (views.find((v) => v.id === sel.value) || { name: '' }).name.replace(/["}]/g, '') + '"}}' : mediaLine(sel.value));
			t.dispatchEvent(new Event('change', { bubbles: true }));
			sel.value = '';
		}));
		main.querySelectorAll('input[data-up]').forEach((inp) => inp.addEventListener('change', async () => {
			const f = inp.files[0]; if (!f) return;
			const name = f.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '');
			$('emsg').textContent = 'Uploading ' + name + '…';
			try {
				const r = await fetch('/api/dsp/media/' + encodeURIComponent(name), { method: 'PUT', body: f, headers: { 'content-type': f.type || 'application/octet-stream' } });
				const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Upload failed');
				mediaFiles = null; await loadMedia();
				const ed = inp.closest('.ed'), t = ed.querySelector(inp.dataset.up === 'fig' ? '[data-k=fig]' : '[data-dk=body]');
				insertAt(t, mediaLine(j.name)); t.dispatchEvent(new Event('change', { bubbles: true }));
				$('emsg').textContent = 'Uploaded ' + j.name + '.';
			} catch (e) { $('emsg').textContent = e.message; }
		}));
		main.querySelectorAll('.ed[data-i]').forEach((el) => {
			const i = +el.dataset.i;
			el.querySelector('[data-k=kind]').addEventListener('change', (e) => { collect(); w.sections[i].kind = e.target.value; changed(); renderEditor(); });
			el.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => {
				collect(); const a = b.dataset.a, ss = w.sections;
				if (a === 'del' && !confirm('Delete section ' + (i + 1) + (ss[i].title ? ', "' + ss[i].title + '"' : '') + '? (Until you save, Close undoes it; after, History.)')) return;
				if (a === 'del') ss.splice(i, 1);
				if (a === 'up' && i > 0) [ss[i - 1], ss[i]] = [ss[i], ss[i - 1]];
				if (a === 'down' && i < ss.length - 1) [ss[i + 1], ss[i]] = [ss[i], ss[i + 1]];
				if (a === 'dup') ss.splice(i + 1, 0, Object.assign(JSON.parse(JSON.stringify(ss[i])), { id: 's' + uid() }));
				if (a === 'addc') ss.splice(i + 1, 0, { id: 's' + uid(), kind: 'cycle', title: '', h: '', t: '', r: '', c: '', fig: '' });
				if (a === 'addt') ss.splice(i + 1, 0, { id: 's' + uid(), kind: 'text', title: '', body: '', fig: '' });
				changed(); renderEditor();
				const again = document.querySelector('.ed[data-i="' + (a === 'up' ? i - 1 : a === 'down' ? i + 1 : a === 'del' ? Math.max(0, i - 1) : i + 1) + '"]'); if (again) again.scrollIntoView({ block: 'center' });
			}));
		});
		main.querySelectorAll('.ed[data-d] [data-a=ddel]').forEach((b) => b.addEventListener('click', () => { const k = b.closest('.ed').dataset.d; if (!confirm('Delete the detail page ' + k + '?')) return; collect(); delete w.details[k]; changed(); renderEditor(); }));
		main.querySelectorAll('.ed[data-p]').forEach((el) => {
			const p = polls[+el.dataset.p];
			el.querySelectorAll('[data-oa]').forEach((b) => b.addEventListener('click', () => {
				collect(); const a = b.dataset.oa, li = b.closest('li'), i = li ? +li.dataset.o : -1, o = p.options;
				if (a === 'add') o.push({ key: '', label: 'New option' });
				if (a === 'del') { if (!confirm('Delete this option? Votes for it are removed when you save.')) return; o.splice(i, 1); }
				if (a === 'up' && i > 0) [o[i - 1], o[i]] = [o[i], o[i - 1]];
				if (a === 'down' && i < o.length - 1) [o[i + 1], o[i]] = [o[i], o[i + 1]];
				changed(); renderEditor();
				const again = document.querySelector('.ed[data-p="' + el.dataset.p + '"]'); if (again) again.scrollIntoView({ block: 'center' });
			}));
		});
		$('eadd').onclick = () => { collect(); w.sections.push({ id: 's' + uid(), kind: 'cycle', title: '', h: '', t: '', r: '', c: '', fig: '' }); changed(); renderEditor(); document.querySelector('.ed[data-i]:last-of-type') && main.querySelectorAll('.ed[data-i]')[w.sections.length - 1].scrollIntoView(); };
		$('eaddt').onclick = () => { collect(); w.sections.push({ id: 's' + uid(), kind: 'text', title: '', body: '', fig: '' }); changed(); renderEditor(); main.querySelectorAll('.ed[data-i]')[w.sections.length - 1].scrollIntoView(); };
		$('eaddd').onclick = () => { collect(); const k = $('enew').value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); if (!k) return; w.details = w.details || {}; if (!w.details[k]) w.details[k] = { title: k, body: '' }; changed(); renderEditor(); const n = document.querySelector('.ed[data-d="' + k + '"]'); if (n) n.scrollIntoView(); };
		if ($('eblank')) $('eblank').onclick = () => { if (confirm('Start a blank write-up? What you have typed here is dropped.')) { localStorage.removeItem(draftKey()); dirty = false; startEdit(true); } };
		$('ecancel').onclick = () => {
			if (dirty && !confirm('Close without saving? Your unsaved edits are dropped.')) return;
			localStorage.removeItem(draftKey()); dirty = false; editing = null; document.body.classList.remove('editing'); render();
			const box = $('decide'); if (box && !R.detail && window.DSP_DECIDE) box.hidden = false;
		};
		$('eexport').onclick = () => { collect(); exportStory(editing, polls); };
		if ($('ehist')) $('ehist').onclick = showHistory;
		const doSave = async () => {
			collect(); $('esave').disabled = $('esave2').disabled = true; $('emsg').textContent = 'Saving…';
			try {
				for (const p of polls) await D.call('poll', { method: 'POST', body: { poll: p.id, question: p.question, hypothesis: p.hypothesis, options: p.options } });
				await save(w);
				localStorage.removeItem(draftKey()); dirty = false;
				location.href = (owner === me.id ? base() : '/DSP/' + R.exp.toUpperCase() + '/' + encodeURIComponent(me.name)) + (R.detail && owner === me.id ? '/' + R.detail : '') + '?saved=1';
			} catch (e) { $('emsg').textContent = 'Not saved: ' + e.message; $('esave').disabled = $('esave2').disabled = false; }
		};
		$('esave').onclick = doSave; $('esave2').onclick = doSave;
	}
	async function loadMedia() {
		if (mediaFiles) return;
		try { mediaFiles = (await D.call('media-list')).files; } catch (e) { mediaFiles = []; }
	}

	// ---------- history ----------
	async function showHistory() {
		const box = $('hist');
		if (!box.hidden) { box.hidden = true; return; }
		box.hidden = false; box.innerHTML = '<p class="meta">Loading…</p>';
		try {
			const lists = [['writeups', me.id, 'Write-up']].concat(polls.map((p) => ['poll', p.id, p.kind === 'rank' ? 'Ranking' : 'Vote']));
			let h = '<div class="ed"><p class="meta">Every save keeps the copy it replaced. Restore puts that copy back in the editor (your vote and ranking options straight away); press Save to keep it.</p>';
			for (const [kind, ref, label] of lists) {
				const v = (await D.call('versions?' + D.q({ kind, ref }))).versions;
				h += '<h3>' + label + '</h3>' + (v.length ? '<ul class="hl">' + v.slice(0, 30).map((x) => '<li>' + esc(new Date(x.saved_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })) + ' <button type="button" class="btn" data-ver="' + x.id + '" data-kind="' + kind + '">Restore</button></li>').join('') + '</ul>' : '<p class="meta">No earlier versions yet.</p>');
			}
			box.innerHTML = h + '</div>';
			box.querySelectorAll('[data-ver]').forEach((b) => b.onclick = async () => {
				const v = await D.call('version?' + D.q({ id: b.dataset.ver }));
				if (v.kind === 'writeups') {
					const w = (v.data.items || []).find((x) => (x.exp || 'glas26dec') === R.exp);
					if (!w) { alert('That version has no write-up of this experiment.'); return; }
					collect(); editing = w; dirty = true; renderEditor(); await showHistory(); $('estate').textContent = 'Restored the copy saved before ' + new Date(v.savedAt).toLocaleString('en-GB') + ': press Save to keep it';
				} else {
					const p = polls.find((p) => p.id === v.ref); if (!p) return;
					collect(); Object.assign(p, { question: v.data.question, hypothesis: v.data.hypothesis, options: v.data.options }); dirty = true; renderEditor(); await showHistory(); $('estate').textContent = 'Restored an earlier ' + (p.kind === 'rank' ? 'ranking' : 'vote') + ': press Save to keep it';
				}
			});
		} catch (e) { box.innerHTML = '<p class="meta">' + esc(e.message) + '</p>'; }
	}

	// ---------- export ----------
	function toMarkdown(w, ps) {
		const out = ['# ' + w.title, '', (w.draft ? '*Draft.* ' : '') + 'By ' + (ownerName || me.name) + (w.updated ? ', ' + w.updated.slice(0, 10) : '') + '.', '', w.abstract || '', ''];
		for (const s of w.sections || []) {
			out.push('## ' + (s.title || 'Untitled') + '   {#' + s.id + '}', '');
			if (s.kind === 'cycle') for (const [k, l] of [['h', 'Hypothesis'], ['t', 'Test'], ['r', 'Result'], ['c', 'Conclusion']]) { if (s[k]) out.push('**' + l + ':** ' + s[k], ''); }
			else out.push(s.body || '', '');
			if (s.fig) out.push(s.fig, '');
		}
		for (const [k, d] of Object.entries(w.details || {})) out.push('---', '', '# Detail page: ' + d.title + '   {#detail-' + k + '}', '', d.body || '', '');
		for (const p of ps) out.push('---', '', '# ' + (p.kind === 'rank' ? 'Ranking' : 'Vote') + ': ' + p.question, '', p.hypothesis || '', '', ...p.options.map((o) => '- ' + o.label), '');
		return out.join('\n');
	}
	function download(name, text, type) {
		const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
	}
	function exportStory(w, ps) {
		const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');
		const stem = R.exp + '-' + (ownerName || me.name || 'story').toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + stamp;
		const json = JSON.stringify({ exported: new Date().toISOString(), exp: R.exp, owner: ownerName, writeup: w, polls: ps.map((p) => ({ id: p.id, kind: p.kind, question: p.question, hypothesis: p.hypothesis, options: p.options })), views: views.filter((v) => v.mine) }, null, 1);
		download(stem + '.json', json, 'application/json');
		setTimeout(() => download(stem + '.md', toMarkdown(w, ps), 'text/markdown'), 400);
		const m = $('emsg'); if (m) m.textContent = 'Exported ' + stem + '.json and .md to your Downloads folder.';
	}

	// ---------- your own view: the starting page (or a copy of a view) with parts added, saved under a name ----------
	// Anyone signed in can add log entries (filtered), notes and charts, drag the parts into order, and save the page as a
	// view of their own at /DSP/<EXPERIMENT>/<view name>. Only its author can change it afterwards (Edit, on that page).
	const ADD = [['log', 'Log entries'], ['note', 'Note'], ['chart', 'Chart']];
	const addButtons = () => ADD.map(([k, l]) => '<button type="button" class="btn" data-add="' + k + '">+ ' + l + '</button>').join('');
	function addBar() {
		const el = $('addbar'); if (!el) return;
		el.innerHTML = '<span class="meta">Add to this page:</span>' + addButtons() + '<span class="meta">then save it as your own view.</span>';
		el.querySelectorAll('[data-add]').forEach((b) => b.onclick = () => startCompose(wu, b.dataset.add));
	}
	function uiOf(s) {
		const body = (s.body || '').trim(), fig = (s.fig || '').trim();
		if (s.kind !== 'cycle' && /^\{\{log[^}]*\}\}$/.test(body) && !fig) return 'log';
		if (s.kind !== 'cycle' && !body && /^\{\{chart [^}]+\}\}$/.test(fig)) return 'chart';
		if (s.kind !== 'cycle' && !fig && !/\{\{/.test(body)) return 'note';
		return 'fixed';
	}
	function newSection(kind) {
		const id = 's' + uid();
		if (kind === 'log') return { id, kind: 'text', title: 'Log entries', body: '{{log cats=critical,fault}}', fig: '' };
		if (kind === 'chart') return { id, kind: 'text', title: 'Chart', body: '', fig: '{{chart all}}' };
		return { id, kind: 'text', title: 'Note', body: '', fig: '' };
	}
	function startCompose(from, add) {
		comp = { title: from.start ? '' : from.title || '', basedOn: from.start ? 'start' : (from.view || from.title || ''), view: '', sections: JSON.parse(JSON.stringify(from.sections || [])) };
		if (add) comp.sections.push(newSection(add));
		const box = $('decide'); if (box) box.hidden = true;
		renderCompose(add ? comp.sections.length - 1 : null);
	}
	function cardHtml(s, i, n) {
		const ui = uiOf(s), what = { log: 'Log entries', note: 'Note', chart: 'Chart', fixed: 'Part' }[ui];
		let h = '<li class="card" data-i="' + i + '" data-ui="' + ui + '"><div class="ctool"><button type="button" class="grip" aria-label="' + what + ', part ' + (i + 1) + ' of ' + n + '. Arrow keys move it."><span aria-hidden="true">⠿</span></button>' +
			'<input class="chead" data-f="title" aria-label="Heading of part ' + (i + 1) + '" value="' + esc(s.title || '') + '" placeholder="Heading">' +
			'<button type="button" class="btn sm" data-c="del" aria-label="Remove part ' + (i + 1) + '">Remove</button></div>';
		if (ui === 'log') {
			const spec = L.parseLogSpec(/^\{\{log([^"}]*)/.exec(s.body)[1]);
			h += '<div class="lctl"><fieldset class="lcats" data-cats="' + esc(spec.cats.join(',')) + '"><legend>Kinds of entry</legend><span class="meta">Loading…</span></fieldset>' +
				'<div class="row"><label>From <input type="number" data-f="from" step="0.5" min="-24" value="' + (spec.from ?? '') + '" placeholder="start"> h</label><label>to <input type="number" data-f="to" step="0.5" min="0" value="' + (spec.to ?? '') + '" placeholder="end"> h</label>' +
				'<label class="grow">Containing <input type="text" data-f="has" value="' + esc(spec.has || '') + '" placeholder="any words, for example stirring"></label></div></div>';
		} else if (ui === 'note') {
			h += '<label class="vlab">Note <textarea data-f="body" rows="3" placeholder="What you see, and why it matters. **bold**, *italic*, - lists and [links](https://…) work.">' + esc(s.body || '') + '</textarea></label>';
		} else if (ui === 'chart') {
			const m = /^\{\{chart (\S+)(?: "([^"]*)")?\}\}$/.exec((s.fig || '').trim()) || [];
			h += '<div class="row"><label class="grow">Chart <select data-f="chart"><option value="all"' + (m[1] === 'all' ? ' selected' : '') + '>All the data, with its controls</option>' +
				views.map((v) => '<option value="' + esc(v.id) + '"' + (m[1] === v.id ? ' selected' : '') + '>' + esc(v.name) + ' (' + esc(v.by) + ')</option>').join('') + '</select></label>' +
				'<label class="grow">Caption <input type="text" data-f="caption" value="' + esc(m[2] || '') + '" placeholder="optional"></label></div>' +
				'<p class="meta">Saved views of the chart are made on the <a href="/dsp/explorer#e-' + esc(R.exp) + '" target="_blank" rel="noopener">full chart page</a> (Views, Save view); they appear in this list.</p>';
		}
		return h + '<div class="cpv">' + cardPreview(s) + '</div></li>';
	}
	function cardPreview(s) { return (s.fig ? md(s.fig) : '') + md(s.body || '') || '<p class="meta">Empty.</p>'; }
	function renderCompose(focus) {
		const main = $('main'), n = comp.sections.length;
		document.body.classList.add('composing');
		const ex = R.exp.toUpperCase();
		let h = '<div class="edbar"><b>Your own view of ' + esc(ex) + '</b><span class="row" style="margin:0"><button type="button" class="btn" id="cclose">Close without saving</button></span></div>';
		h += '<p class="meta">Add parts, drag them into order (or use the arrow keys on a grip ⠿), then name the view and save it. It is saved at /DSP/' + esc(ex) + '/<i>its name</i>, for everyone signed in to see; only you can change it.</p>';
		h += '<ol class="cards" data-sort>' + comp.sections.map((s, i) => cardHtml(s, i, n)).join('') + '</ol>';
		h += '<div class="addbar"><span class="meta">Add:</span>' + addButtons() + '</div>';
		h += '<div class="ed savebar">' + (me.name ? '' : '<label>Your name, which others see beside your view <input id="cname" maxlength="24" placeholder="for example Ada L" autocomplete="nickname"></label>') +
			'<label>Name of the view (also its link) <input id="cview" maxlength="24" value="' + esc(comp.view) + '" placeholder="for example Stirring faults"></label>' +
			'<label>Title (optional) <input id="ctitle" maxlength="140" value="' + esc(comp.title) + '" placeholder="' + esc(ex) + ': what this view shows"></label>' +
			'<div class="row"><button type="button" class="btn pri" id="csave">Save as a view</button><span class="meta" id="cmsg" aria-live="polite"></span></div><p class="vh" aria-live="assertive" id="clive"></p></div>';
		main.innerHTML = h;
		after(main);
		wireCompose();
		if (focus != null) { const c = main.querySelectorAll('.card')[focus]; if (c) { c.scrollIntoView({ block: 'center' }); const f = c.querySelector('textarea, select, input[type=number], .chead'); if (f) f.focus({ preventScroll: true }); } }
	}
	function wireCompose() {
		const main = $('main');
		const cards = () => [...main.querySelectorAll('.card')];
		expData().then(({ D: d }) => {
			for (const fs of main.querySelectorAll('.lcats')) {
				const on = new Set(fs.dataset.cats.split(',').filter(Boolean));
				fs.innerHTML = '<legend>Kinds of entry</legend>' + (d.categories || []).map((c) => '<label class="tg"><input type="checkbox" value="' + esc(c.key) + '"' + (on.has(c.key) ? ' checked' : '') + '><span class="ln ' + esc(c.key) + '"></span>' + esc(c.label) + ' <span class="meta">' + c.count + '</span></label>').join('');
			}
		}).catch(() => {});
		main.querySelectorAll('.card').forEach((card) => {
			const s = comp.sections[+card.dataset.i], ui = card.dataset.ui, pv = card.querySelector('.cpv');
			const redraw = () => { pv.innerHTML = cardPreview(s); after(pv); };
			let t = null;
			const changed = (now) => {
				if (ui === 'log') {
					const cats = [...card.querySelectorAll('.lcats input:checked')].map((x) => x.value);
					const v = (f) => card.querySelector('[data-f=' + f + ']').value;
					s.body = '{{log ' + L.logSpecText({ cats, from: v('from'), to: v('to'), has: v('has') }) + '}}';
				} else if (ui === 'note') s.body = card.querySelector('[data-f=body]').value;
				else if (ui === 'chart') s.fig = '{{chart ' + card.querySelector('[data-f=chart]').value + (card.querySelector('[data-f=caption]').value.trim() ? ' "' + card.querySelector('[data-f=caption]').value.trim().replace(/["}]/g, '') + '"' : '') + '}}';
				clearTimeout(t); t = setTimeout(redraw, now ? 0 : 400);
			};
			card.querySelector('[data-f=title]').addEventListener('input', (e) => { s.title = e.target.value; });
			card.querySelectorAll('.lctl, [data-f=body]').forEach((x) => x.addEventListener('input', () => changed(false)));
			card.querySelectorAll('.lctl').forEach((x) => x.addEventListener('change', () => changed(true)));
			card.querySelectorAll('[data-f=chart]').forEach((x) => x.addEventListener('change', () => changed(true)));
			card.querySelectorAll('[data-f=caption]').forEach((x) => x.addEventListener('change', () => changed(true)));
			card.querySelector('[data-c=del]').onclick = () => { comp.sections.splice(+card.dataset.i, 1); keepFields(); renderCompose(Math.min(+card.dataset.i, comp.sections.length - 1)); $('clive').textContent = 'Removed.'; };
		});
		const ol = main.querySelector('ol.cards');
		if (window.DSP_SORT && ol) window.DSP_SORT(ol, (from, to, how) => {
			keepFields(); comp.sections = L.moveItem(comp.sections, from, to); renderCompose(null);
			const g = cards()[to] && cards()[to].querySelector('.grip'); if (g) { if (how === 'key') g.focus(); else g.closest('.card').scrollIntoView({ block: 'nearest' }); }
			$('clive').textContent = 'Moved to part ' + (to + 1) + ' of ' + comp.sections.length + '.';
		});
		main.querySelectorAll('.addbar [data-add]').forEach((b) => b.onclick = () => { keepFields(); comp.sections.push(newSection(b.dataset.add)); renderCompose(comp.sections.length - 1); });
		$('cclose').onclick = () => { if (!confirm('Close without saving? What you added is dropped.')) return; comp = null; document.body.classList.remove('composing'); render(); scrollTo(0, 0); const box = $('decide'); if (box && window.DSP_DECIDE && !R.start && !viewName) box.hidden = false; };
		$('csave').onclick = saveView;
	}
	function keepFields() { comp.view = $('cview') ? $('cview').value : comp.view; comp.title = $('ctitle') ? $('ctitle').value : comp.title; }
	async function saveView() {
		const msg = $('cmsg'); keepFields();
		const name = comp.view.trim().replace(/\s+/g, ' ');
		if (!/^[\p{L}\p{N} _-]{2,24}$/u.test(name)) { msg.textContent = 'Give the view a name of 2 to 24 letters, digits, spaces, hyphens or underscores.'; $('cview').focus(); return; }
		$('csave').disabled = true; msg.textContent = 'Saving…';
		try {
			if (!me.name) {
				const r = await D.call('name', { method: 'POST', body: { name: ($('cname') || { value: '' }).value } });
				me.name = r.name;
				if (!docs.some((d) => d.id === me.id)) docs.push({ id: me.id, data: { items: [] } });
			}
			const same = myDoc().find((x) => sameExp(x) && x.view && key(x.view) === key(name));
			if (same && !confirm('You already have a view called "' + same.view + '". Replace it with this one?')) { $('csave').disabled = false; msg.textContent = ''; return; }
			const w = { id: same ? same.id : 'w' + uid(), exp: R.exp, view: name, title: comp.title.trim() || name, abstract: '', sections: comp.sections, details: {}, created: same && same.created ? same.created : new Date().toISOString(), basedOn: comp.basedOn };
			await save(w);
			location.href = '/DSP/' + R.exp.toUpperCase() + '/' + encodeURIComponent(name) + '?saved=1';
		} catch (e) { msg.textContent = 'Not saved: ' + e.message; $('csave').disabled = false; }
	}

	// ---------- start ----------
	(async () => {
		me = await D.me;
		if (me.error) { $('msg').textContent = me.error.status === 401 ? 'Please sign in to read this write-up.' : 'The write-up could not be loaded: ' + me.error.message; return; }
		if (me.ownerError && !R.start) { $('main').innerHTML = '<h1>Not found</h1><p>' + esc(me.ownerError) + '</p><p><a class="btn" href="/dsp/explorer#e-' + esc(R.exp) + '">Show all data</a></p>'; return; }
		owner = me.ownerId; viewName = R.start ? null : me.view || null;
		$('expname').textContent = me.exp || R.exp.toUpperCase();
		$('alldata').href = '/dsp/explorer#e-' + R.exp;
		// The report builder (/DSP/reports), opened with this experiment. MN01 is the only unit in the data files so far.
		if ($('compare')) $('compare').href = '/DSP/reports?add=mn01/' + encodeURIComponent(R.exp);
		try {
			const [w, v, p] = await Promise.all([D.call('docs/writeups'), D.call('docs/views'), D.profiles([owner]), D.call('media-list').then((r) => { mediaFiles = r.files; }, () => { mediaFiles = []; })]);
			docs = w.docs;
			const names = await D.profiles(v.docs.map((d) => d.id));
			views = v.docs.flatMap((d) => (d.data.items || []).map((x) => ({ id: x.id, name: x.name, by: d.id === me.id ? 'you' : (names[d.id] && names[d.id].name) || 'someone', mine: d.id === me.id })))
				.sort((a, b) => (b.mine - a.mine));
			ownerName = (p[owner] && p[owner].name) || R.owner || '';
		} catch (e) { $('msg').textContent = 'The write-up could not be loaded: ' + e.message; return; }
		wu = R.start ? startDoc() : find();
		if (R.start) $('foot').textContent = 'Data: ' + (me.exp || R.exp.toUpperCase()) + '\'s Pioreactor, read only. OD readings are uncalibrated. Text and data CC BY 4.0, credit AMYBO and the people who ran the experiment.';
		render();
		// Own write-up or view: Edit. The starting page or someone's view: make a view of your own from it. Someone's
		// write-up: Customise (a copy as your own write-up).
		const mineHere = owner === me.id && wu && !R.start;
		$('customise').textContent = mineHere ? (R.detail ? 'Edit this page' : 'Edit') : (R.start || viewName) && wu ? 'Make your own view' : 'Customise view';
		$('unfold').hidden = !!R.start || !wu || !!R.detail;
		if (/[?&]saved=1/.test(location.search)) { const n = document.createElement('p'); n.className = 'saved'; n.setAttribute('role', 'status'); n.textContent = 'Saved. History, in the editor, can put back the previous copy.'; $('main').prepend(n); history.replaceState(null, '', location.pathname + location.hash); setTimeout(() => n.remove(), 6000); }
		$('customise').onclick = () => (!mineHere && (R.start || viewName) && wu ? startCompose(wu) : startEdit(false));
		$('unfold').onclick = () => {
			const open = $('unfold').getAttribute('aria-pressed') !== 'true';
			document.querySelectorAll('#main details.more, #main ul.fold details').forEach((d) => { d.open = open; });
			$('unfold').setAttribute('aria-pressed', String(open)); $('unfold').textContent = open ? 'Fold the text' : 'Show all text';
		};
		if (location.hash) { const t = document.getElementById(location.hash.slice(1)); if (t) t.scrollIntoView(); }
	})();
})();
