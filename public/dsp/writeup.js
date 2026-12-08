// amybo.org DSP write-up page: /DSP/<EXPERIMENT>/<Name> is that person's write-up, /DSP/<EXPERIMENT>/<Name>/<detail> one of
// its detail pages. A write-up is one short narrative of hypothesis, test, result and conclusion cycles; every step can
// link to a detail page, a chart (a saved view of the explorer, /dsp/, shown live) or a picture. "Customise view" copies
// it (or starts a blank one) as the reader's own, editable, saved at /DSP/<EXPERIMENT>/<their name>.
(() => {
	'use strict';
	const D = window.DSP, R = window.DSP_ROUTE || { exp: 'glas26dec', owner: null, detail: null };
	const esc = D.esc;
	const $ = (id) => document.getElementById(id);
	let me = null, owner = null, ownerName = '', wu = null, docs = [], views = [], editing = null;
	const base = () => '/DSP/' + R.exp.toUpperCase() + '/' + encodeURIComponent(ownerName || R.owner || '');

	// ---------- a small, safe Markdown ----------
	// Everything is escaped first; only these forms make markup: **bold**, *italic*, `code`, [text](target) with target
	// detail:<slug>, data:<hash>, media:<file>, https://…; blocks: ## heading, - list, | table |, ``` code ```, > question,
	// ![alt](media:<file> "caption"), {{chart <viewId> "caption"}}, {{video <file> "caption"}}, {{frames a.jpg b.jpg "caption"}}.
	// {{rank}} on a line of its own: the owner's ranking (rank.js), if they have one.
	const media = (f) => '/api/dsp/media/' + encodeURIComponent(f);
	function href(t) {
		if (t.startsWith('detail:')) return base() + '/' + t.slice(7).replace(/[^a-z0-9-]/g, '');
		if (t.startsWith('data:')) return '/dsp/#' + t.slice(5).replace(/[^a-z0-9-]/gi, '');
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
			if ((m = /^!\[([^\]]*)\]\(media:([a-z0-9._-]+)(?: "([^"]*)")?\)$/.exec(l))) { flush(); out.push('<figure><a href="' + media(m[2]) + '" target="_blank" rel="noopener"><img src="' + media(m[2]) + '" alt="' + esc(m[1]) + '" loading="lazy"></a>' + (m[3] ? '<figcaption>' + inline(m[3]) + '</figcaption>' : '') + '</figure>'); i++; continue; }
			if (/^\{\{rank\}\}$/.test(l.trim())) { flush(); out.push('<div class="rankbox" data-rank hidden></div>'); i++; continue; }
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
			const id = (args[0] || '').replace(/[^a-z0-9]/gi, '');
			const v = views.find((v) => v.id === id);
			return '<figure><iframe loading="lazy" title="' + esc(v ? v.name : 'Chart') + '" src="/dsp/?embed=1#' + id + '"></iframe>' + cap + '<div class="meta"><a href="/dsp/#' + id + '">Open this chart with every control</a></div></figure>';
		}
		if (kind === 'video') { const f = (args[0] || '').replace(/[^a-z0-9._-]/gi, ''); return '<figure><video controls preload="metadata" playsinline src="' + media(f) + '"></video>' + cap + '</figure>'; }
		const imgs = args.filter((f) => /^[a-z0-9._-]+$/i.test(f)).map((f) => '<a href="' + media(f) + '" target="_blank" rel="noopener"><img src="' + media(f) + '" alt="' + esc(f.replace(/[-_.]/g, ' ')) + '" loading="lazy"></a>').join('');
		return '<figure><div class="frames">' + imgs + '</div>' + cap + '</figure>';
	}

	// ---------- reading ----------
	function find() {
		const mine = docs.find((d) => d.id === owner);
		const items = (mine && mine.data.items) || [];
		return items.find((w) => (w.exp || 'glas26dec') === R.exp) || null;
	}
	function render() {
		const main = $('main');
		if (!wu) {
			main.innerHTML = '<h1>No write-up yet</h1><p>' + esc(ownerName || R.owner || 'This person') + ' has not written up ' + esc(R.exp.toUpperCase()) + ' yet.</p><p><a class="btn" href="/dsp/#e-' + esc(R.exp) + '">Show all data</a></p>';
			return;
		}
		document.title = wu.title + ' · AMYBO DSP';
		const by = '<p class="byline">' + esc(ownerName) + (wu.draft ? ' <span class="badge">Draft</span>' : '') + (wu.forkedFrom ? ' · based on ' + esc(wu.forkedFrom.title) + ' by ' + esc(wu.forkedFrom.by) : '') + (wu.updated ? ' · ' + esc(new Date(wu.updated).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })) : '') + '</p>';
		if (R.detail) {
			const d = (wu.details || {})[R.detail];
			main.innerHTML = '<p class="crumb"><a href="' + base() + '">Back to the write-up: ' + esc(wu.title) + '</a></p>' + (d ? '<h1>' + esc(d.title) + '</h1>' + by + md(d.body) : '<h1>Not found</h1><p>This write-up has no page called ' + esc(R.detail) + '.</p>') + '<p class="crumb" style="margin-top:28px"><a href="' + base() + '">Back to the write-up</a></p>';
			return;
		}
		let h = '<h1>' + esc(wu.title) + '</h1>' + by + (wu.abstract ? '<div class="abstract">' + md(wu.abstract) + '</div>' : '');
		for (const s of wu.sections || []) {
			h += '<section' + (/^[a-z0-9-]{1,40}$/i.test(s.id || '') ? ' id="' + s.id + '"' : '') + ' class="' + (s.kind === 'cycle' ? 'cycle' : 'text') + '"><h2>' + inline(s.title || '') + '</h2>';
			if (s.kind === 'cycle') {
				h += '<dl>' + [['h', 'Hypothesis'], ['t', 'Test'], ['r', 'Result'], ['c', 'Conclusion']].filter(([k]) => s[k]).map(([k, label]) => '<dt>' + label + '</dt><dd>' + md(s[k]) + (k === 'r' && s.fig ? md(s.fig) : '') + '</dd>').join('') + '</dl>';
				if (!s.r && s.fig) h += md(s.fig);
			} else h += md(s.body) + (s.fig ? md(s.fig) : '');
			h += '</section>';
		}
		h += '<p class="more" style="margin-top:32px">Every reading, the full experiment log and the automatic write-up: <a href="/dsp/#e-' + esc(R.exp) + '">Show all data</a>.' + (wu.details && Object.keys(wu.details).length ? ' Detail pages: ' + Object.entries(wu.details).map(([k, d]) => '<a href="' + base() + '/' + esc(k) + '">' + esc(d.title) + '</a>').join(', ') + '.' : '') + '</p>';
		main.innerHTML = h;
		if (window.DSP_RANK) window.DSP_RANK.mount(main.querySelector('[data-rank]'));
	}

	// ---------- customising ----------
	const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
	function blank() {
		return { id: 'w' + uid(), exp: R.exp, title: 'My reading of ' + R.exp.toUpperCase(), draft: true, abstract: 'One or two sentences: what you think happened.', sections: [{ id: uid(), kind: 'cycle', title: 'First question', h: '', t: '', r: '', c: '', fig: '' }], details: {} };
	}
	function myDoc() { const d = docs.find((d) => d.id === me.id); return d ? JSON.parse(JSON.stringify(d.data.items || [])) : []; }
	async function save(w) {
		const items = myDoc().filter((x) => x.id !== w.id && (x.exp || 'glas26dec') !== w.exp);
		w.updated = new Date().toISOString();
		items.push(w);
		await D.call('docs/writeups/' + encodeURIComponent(me.id), { method: 'PUT', body: { items } });
	}
	function startEdit(fromScratch) {
		if (!me.name) { alert('Choose the name others see first: it is in the vote section at the foot of any write-up, or ask the organiser.'); return; }
		const own = owner === me.id && wu;
		let w;
		if (own && !fromScratch) w = JSON.parse(JSON.stringify(wu));
		else if (fromScratch || !wu) w = blank();
		else { w = JSON.parse(JSON.stringify(wu)); w.id = 'w' + uid(); w.draft = true; w.title = wu.title; w.forkedFrom = { by: ownerName, title: wu.title, at: wu.updated || '' }; }
		editing = w; renderEditor();
	}
	function viewOptions(sel) {
		const id = (/\{\{chart ([a-z0-9]+)/i.exec(sel || '') || [])[1] || '';
		return '<option value="">No chart</option>' + views.map((v) => '<option value="' + esc(v.id) + '"' + (v.id === id ? ' selected' : '') + '>' + esc(v.name) + ' (' + esc(v.by) + ')</option>').join('');
	}
	function renderEditor() {
		const w = editing, main = $('main');
		const mineExisting = myDoc().find((x) => (x.exp || 'glas26dec') === R.exp);
		let h = '<h1>Customise: your own write-up</h1><p class="meta">Saved as yours at <b>' + esc('/DSP/' + R.exp.toUpperCase() + '/' + me.name) + '</b>. ' + (w.forkedFrom ? 'A copy of ' + esc(w.forkedFrom.by) + '\'s; theirs is not changed. ' : '') + (mineExisting && mineExisting.id !== w.id ? '<b>Saving replaces your current write-up of this experiment.</b> ' : '') +
			'Charts are saved views: make one in the <a href="/dsp/#e-' + esc(R.exp) + '" target="_blank" rel="noopener">chart builder</a> (any series, filters, bands, lines, one OFF window or a comparison; press Save view), then pick it below. Links: [text](detail:page-name) to a detail page, [text](https://…) to a web page.</p>';
		h += '<div class="ed"><label>Title <input id="et" maxlength="140" value="' + esc(w.title) + '"></label><label>Summary <textarea id="ea" rows="3">' + esc(w.abstract || '') + '</textarea></label><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="ed" style="width:auto"' + (w.draft ? ' checked' : '') + '> Draft (shown with a Draft badge)</label></div>';
		(w.sections || []).forEach((s, i) => {
			h += '<div class="ed" data-i="' + i + '"><div class="row"><b>Section ' + (i + 1) + '</b><select data-k="kind" style="width:auto"><option value="cycle"' + (s.kind === 'cycle' ? ' selected' : '') + '>Hypothesis, test, result, conclusion</option><option value="text"' + (s.kind !== 'cycle' ? ' selected' : '') + '>Plain text</option></select><button type="button" class="btn" data-a="up">Up</button><button type="button" class="btn" data-a="down">Down</button><button type="button" class="btn" data-a="del">Remove</button></div>';
			h += '<label>Heading <input data-k="title" value="' + esc(s.title || '') + '"></label>';
			if (s.kind === 'cycle') for (const [k, l] of [['h', 'Hypothesis'], ['t', 'Test'], ['r', 'Result'], ['c', 'Conclusion']]) h += '<label>' + l + ' <textarea data-k="' + k + '" rows="2">' + esc(s[k] || '') + '</textarea></label>';
			else h += '<label>Text <textarea data-k="body" rows="4">' + esc(s.body || '') + '</textarea></label>';
			h += '<label>Chart under the result <select data-k="chart">' + viewOptions(s.fig) + '</select></label><label>Chart caption <input data-k="cap" value="' + esc((/"([^"]*)"\}\}/.exec(s.fig || '') || [])[1] || '') + '"></label></div>';
		});
		h += '<div class="row"><button type="button" class="btn" id="eadd">Add a hypothesis cycle</button><button type="button" class="btn" id="eaddt">Add a text section</button></div>';
		const det = Object.entries(w.details || {});
		h += '<h2>Detail pages</h2><p class="meta">Each is its own page; link to it from any step with [text](detail:name).</p>' + det.map(([k, d]) => '<div class="ed" data-d="' + esc(k) + '"><div class="row"><b>detail:' + esc(k) + '</b><button type="button" class="btn" data-a="ddel">Remove</button></div><label>Title <input data-dk="title" value="' + esc(d.title) + '"></label><label>Text <textarea data-dk="body" rows="6">' + esc(d.body) + '</textarea></label></div>').join('');
		h += '<div class="row"><input id="enew" placeholder="new-page-name" style="max-width:240px;font:inherit;padding:6px"><button type="button" class="btn" id="eaddd">Add a detail page</button></div>';
		h += '<div class="row" style="margin-top:22px"><button type="button" class="btn pri" id="esave">Save my write-up</button><button type="button" class="btn" id="eblank">Start blank instead</button><button type="button" class="btn" id="ecancel">Cancel</button><span class="meta" id="emsg" aria-live="polite"></span></div>';
		main.innerHTML = h;
		const box = $('decide'); if (box) box.hidden = true;
		wireEditor();
		scrollTo(0, 0);
	}
	function collect() {
		const w = editing;
		w.title = $('et').value.trim() || 'Untitled'; w.abstract = $('ea').value; w.draft = $('ed').checked;
		document.querySelectorAll('.ed[data-i]').forEach((el) => {
			const s = w.sections[+el.dataset.i];
			el.querySelectorAll('[data-k]').forEach((f) => { const k = f.dataset.k; if (['title', 'h', 't', 'r', 'c', 'body'].includes(k)) s[k] = f.value; });
			const chart = el.querySelector('[data-k=chart]').value, cap = el.querySelector('[data-k=cap]').value.replace(/["}]/g, '');
			s.fig = chart ? '{{chart ' + chart + (cap ? ' "' + cap + '"' : '') + '}}' : (/\{\{chart/.test(s.fig || '') ? '' : s.fig || '');
		});
		document.querySelectorAll('.ed[data-d]').forEach((el) => { const d = w.details[el.dataset.d]; d.title = el.querySelector('[data-dk=title]').value; d.body = el.querySelector('[data-dk=body]').value; });
	}
	function wireEditor() {
		const w = editing;
		document.querySelectorAll('.ed[data-i]').forEach((el) => {
			const i = +el.dataset.i;
			el.querySelector('[data-k=kind]').addEventListener('change', (e) => { collect(); w.sections[i].kind = e.target.value; renderEditor(); });
			el.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => {
				collect(); const a = b.dataset.a, ss = w.sections;
				if (a === 'del') ss.splice(i, 1);
				if (a === 'up' && i > 0) [ss[i - 1], ss[i]] = [ss[i], ss[i - 1]];
				if (a === 'down' && i < ss.length - 1) [ss[i + 1], ss[i]] = [ss[i], ss[i + 1]];
				renderEditor();
			}));
		});
		document.querySelectorAll('.ed[data-d] [data-a=ddel]').forEach((b) => b.addEventListener('click', () => { collect(); delete w.details[b.closest('.ed').dataset.d]; renderEditor(); }));
		$('eadd').onclick = () => { collect(); w.sections.push({ id: uid(), kind: 'cycle', title: '', h: '', t: '', r: '', c: '', fig: '' }); renderEditor(); };
		$('eaddt').onclick = () => { collect(); w.sections.push({ id: uid(), kind: 'text', title: '', body: '', fig: '' }); renderEditor(); };
		$('eaddd').onclick = () => { collect(); const k = $('enew').value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); if (!k) return; w.details = w.details || {}; if (!w.details[k]) w.details[k] = { title: k, body: '' }; renderEditor(); };
		$('eblank').onclick = () => { if (confirm('Start a blank write-up? What you have typed here is dropped.')) startEdit(true); };
		$('ecancel').onclick = () => { editing = null; render(); const box = $('decide'); if (box && !R.detail && window.DSP_DECIDE) box.hidden = false; };
		$('esave').onclick = async () => {
			collect(); $('esave').disabled = true;
			try { await save(w); location.href = '/DSP/' + R.exp.toUpperCase() + '/' + encodeURIComponent(me.name); }
			catch (e) { $('emsg').textContent = e.message; $('esave').disabled = false; }
		};
	}

	// ---------- start ----------
	(async () => {
		me = await D.me;
		if (me.error) { $('msg').textContent = me.error.status === 401 ? 'Please sign in to read this write-up.' : 'The write-up could not be loaded: ' + me.error.message; return; }
		if (me.ownerError) { $('main').innerHTML = '<h1>Not found</h1><p>' + esc(me.ownerError) + '</p><p><a class="btn" href="/dsp/#e-' + esc(R.exp) + '">Show all data</a></p>'; return; }
		owner = me.ownerId;
		$('expname').textContent = me.exp || R.exp.toUpperCase();
		$('alldata').href = '/dsp/#e-' + R.exp;
		try {
			const [w, v, p] = await Promise.all([D.call('docs/writeups'), D.call('docs/views'), D.profiles([owner])]);
			docs = w.docs;
			const names = await D.profiles(v.docs.map((d) => d.id));
			views = v.docs.flatMap((d) => (d.data.items || []).map((x) => ({ id: x.id, name: x.name, by: d.id === me.id ? 'you' : (names[d.id] && names[d.id].name) || 'someone', mine: d.id === me.id })))
				.sort((a, b) => (b.mine - a.mine));
			ownerName = (p[owner] && p[owner].name) || R.owner || '';
		} catch (e) { $('msg').textContent = 'The write-up could not be loaded: ' + e.message; return; }
		wu = find();
		render();
		$('customise').textContent = owner === me.id && wu ? 'Edit my write-up' : 'Customise view';
		$('customise').onclick = () => startEdit(false);
		if (location.hash) { const t = document.getElementById(location.hash.slice(1)); if (t) t.scrollIntoView(); }
	})();
})();
