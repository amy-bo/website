// amybo.org DSP: what the claude.ai version of this page got from claude.ai (its database and who is signed in), now
// from amybo.org's /api/dsp/*, plus the end of a story: the hypothesis, the forum thread and the vote.
// Loaded before the page's own script, which is the claude.ai DSP v3 code with a few lines changed (see the website
// README, "DSP story pages").
(() => {
	'use strict';
	const API = '/api/dsp/';
	const ROUTE = window.DSP_ROUTE || { exp: null, owner: null };
	window.DSP_DATA = API + 'data/';
	const POLL_MS = 30000;
	const q = (o) => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
	const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

	async function call(path, opts = {}) {
		const res = await fetch(API + path, { credentials: 'same-origin', headers: opts.body ? { 'content-type': 'application/json' } : {}, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
		let data = null;
		try { data = await res.json(); } catch (e) {}
		if (!res.ok) { const err = new Error((data && data.error) || 'HTTP ' + res.status); err.code = (data && data.code) || (res.status === 403 ? 'invalid_argument' : 'unavailable'); err.status = res.status; throw err; }
		return data;
	}

	// ---------- who is signed in ----------
	const expForMe = ROUTE.exp || 'glas26dec';
	const mePromise = call('me?' + q({ exp: expForMe, owner: ROUTE.owner })).catch((e) => ({ error: e }));

	// ---------- a stand-in for claude.use("db") and claude.use("user") ----------
	const listeners = { views: [], notes: [], stories: [] };
	const cache = {};
	const snap = (docs) => ({ docs: docs.map((d) => ({ id: d.id, data: () => d.data })), metadata: { fromCache: false } });
	async function refresh(coll) {
		try {
			const r = await call('docs/' + coll);
			cache[coll] = r.docs;
			for (const [ok] of listeners[coll]) ok(snap(r.docs));
		} catch (e) {
			for (const [, bad] of listeners[coll]) if (bad) bad({ code: e.code || 'unavailable' });
		}
	}
	setInterval(() => { if (document.visibilityState === 'visible') for (const c of Object.keys(listeners)) if (listeners[c].length) refresh(c); }, POLL_MS);

	const db = {
		doc(path) {
			if (path !== 'meta/owner') throw new Error('unsupported doc ' + path);
			return {
				onSnapshot(ok) {
					mePromise.then((me) => {
						const id = me && me.ownerId;
						ok({ exists: !!id, data: () => ({ id }) });
					});
					return () => {};
				},
			};
		},
		collection(coll) {
			if (!listeners[coll]) throw new Error('unsupported collection ' + coll);
			return {
				onSnapshot(ok, bad) {
					listeners[coll].push([ok, bad]);
					if (cache[coll]) ok(snap(cache[coll])); else refresh(coll);
					return () => {};
				},
				doc(author) {
					return {
						async set(data) {
							await call('docs/' + coll + '/' + encodeURIComponent(author), { method: 'PUT', body: data });
							await refresh(coll);
						},
					};
				},
			};
		},
	};
	const profiles = {};
	const user = {
		async id() { const me = await mePromise; return me && me.id; },
		async isOwner() { const me = await mePromise; return !!(me && me.admin); },
		async can(what) { const me = await mePromise; return what === 'data.write' ? !!(me && me.name) : true; },
		async profiles(ids) {
			const need = ids.filter((i) => !(i in profiles));
			if (need.length) { const r = await call('profiles?' + q({ ids: need.join(',') })); Object.assign(profiles, r); }
			return Object.fromEntries(ids.map((i) => [i, profiles[i] || { name: '' }]));
		},
	};
	// For the write-up page (writeup.js).
	window.DSP = { call, me: mePromise, profiles: (ids) => user.profiles(ids), refresh, cache, listeners, esc, q };
	window.claude = {
		async use(what) {
			const me = await mePromise;
			if (me.error) return null;
			return what === 'db' ? db : what === 'user' ? user : null;
		},
	};

	// ---------- the end of the story: hypothesis, forum thread, vote ----------
	let me = null, poll = null, forum = null, shown = false, ownerName = ROUTE.owner, atLast = null;
	if (ROUTE.detail) return; // detail pages have no vote
	const el = () => document.getElementById('decide');
	const fmt = (iso) => { if (!iso) return ''; const d = new Date(iso); return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) + ', ' + d.toISOString().slice(11, 16) + ' UTC'; };
	const paras = (t) => String(t || '').split(/\n{2,}/).map((p) => '<p>' + esc(p).replace(/\n/g, '<br>') + '</p>').join('');

	function choiceLabel(c) {
		if (!poll) return c;
		if (c.startsWith('o:')) { const o = poll.options.find((o) => 'o:' + o.key === c); return o ? o.label : c; }
		const s = poll.suggestions.find((s) => 's:' + s.id === c); return s ? 'Other: ' + s.title : 'A removed suggestion';
	}

	function resultsHtml() {
		const r = poll.results;
		if (!r) return "<p class='meta'>The results appear once you have voted, and for everyone when the vote closes.</p>";
		const choices = [...poll.options.map((o) => 'o:' + o.key), ...poll.suggestions.map((s) => 's:' + s.id)];
		const col = (role, title) => {
			const n = r.total[role];
			const rows = choices.map((c) => { const k = r[role][c] || 0; const pc = n ? Math.round((100 * k) / n) : 0;
				return "<li><div class='rl'><span>" + esc(choiceLabel(c)) + "</span><b>" + k + (n ? ' (' + pc + ' %)' : '') + "</b></div><div class='rb'><span style='width:" + pc + "%'></span></div></li>"; }).join('');
			return "<div class='rcol' data-role='" + role + "'><h4>" + esc(title) + ' <span class="meta">' + n + (n === 1 ? ' vote' : ' votes') + '</span></h4><ul class="rlist">' + rows + '</ul></div>';
		};
		return "<div class='rgrid'>" + col('owner', 'Owners: the ' + poll.expLabel + ' class') + col('viewer', 'Viewers: everyone else signed in') + '</div>';
	}

	function render() {
		const box = el(); if (!box || !poll) return;
		const who = esc(ownerName || 'The author');
		const roleLine = me.role === 'owner'
			? 'You vote as an <b>owner</b> of ' + esc(poll.expLabel) + (me.admin ? ' (organiser).' : ' (you joined with the class code).')
			: 'You vote as a <b>viewer</b>: owners are the people who joined ' + esc(poll.expLabel) + ' with its class code.';
		let h = "<div class='dwrap'><h2 id='dech'>" + (window.DSP_WRITEUP ? 'Next steps: ' + who + "'s question" : who + "'s hypothesis") + "</h2><blockquote class='hyp'>" + paras(poll.hypothesis) + '</blockquote>';
		// Forum
		h += "<h3>From the forum</h3><div id='dforum'>";
		if (!poll.forumTopic) h += "<p class='meta'>No forum thread is linked to this story yet.</p>";
		else if (!forum) h += "<p class='meta'>Loading the forum thread…</p>";
		else if (forum.error) h += "<p class='meta'>" + esc(forum.error) + " <a href='https://forum.amybo.org/t/" + poll.forumTopic + "' target='_blank' rel='noopener'>Open the thread on the forum</a>.</p>";
		else {
			const t = forum.topic;
			h += "<p class='meta'>Read only, from <a href='" + esc(t.url) + "' target='_blank' rel='noopener'>" + esc(t.title) + '</a> on forum.amybo.org. Reply there; new posts appear here within a few minutes.</p><ol class="posts">';
			h += t.posts.map((p) => "<li class='post'><div class='meta'><b>" + esc(p.name || p.user) + '</b> @' + esc(p.user) + ', ' + esc(fmt(p.at)) + " · <a href='" + esc(p.url) + "' target='_blank' rel='noopener'>on the forum</a></div>" + paras(p.text) + '</li>').join('');
			h += '</ol>' + (t.more ? "<p class='meta'><a href='" + esc(t.url) + "' target='_blank' rel='noopener'>" + t.more + ' more on the forum</a></p>' : '');
		}
		h += '</div>';
		if (poll.canManage) h += "<details class='admin'><summary>Organiser: forum thread and vote</summary><div class='row'><label>Forum thread <input type='text' id='dtopic' placeholder='https://forum.amybo.org/t/…' value='" + (poll.forumTopic ? 'https://forum.amybo.org/t/' + poll.forumTopic : '') + "'></label><button type='button' id='dtopicsave'>Link thread</button></div><div class='row'><button type='button' id='dclose'>" + (poll.status === 'open' ? 'Close the vote' : 'Reopen the vote') + "</button><span class='meta' id='dadmmsg'></span></div></details>";
		// Vote
		h += "<h3 id='dq'>" + esc(poll.question) + '</h3>';
		if (poll.status === 'closed') h += "<p class='closed'>The vote closed on " + esc(fmt(poll.closedAt)) + '.</p>';
		h += "<p class='meta'>" + roleLine + ' One vote each; you can change it until the vote closes.</p>';
		if (!me.name) h += "<form id='dname' class='row namef'><label>The name others see beside your vote <input type='text' id='dnamein' maxlength='24' required placeholder='for example Ada L'></label><button type='submit' class='pri'>Save name</button><span class='meta' id='dnamemsg'></span></form>";
		const dis = poll.status !== 'open' || !me.name ? ' disabled' : '';
		h += "<form id='dvote'><fieldset class='opts'" + dis + "><legend class='vh'>" + esc(poll.question) + '</legend>';
		const radio = (val, label, extra) => "<label class='opt'><input type='radio' name='dchoice' value='" + esc(val) + "'" + (poll.myChoice === val ? ' checked' : '') + '> <span>' + label + '</span>' + (extra || '') + '</label>';
		h += poll.options.map((o) => radio('o:' + o.key, esc(o.label))).join('');
		h += poll.suggestions.map((s) => radio('s:' + s.id, '<b>Other:</b> ' + esc(s.title) + " <span class='meta'>suggested by " + esc(s.mine ? 'you' : s.by) + '</span>', s.text ? "<span class='stext'>" + esc(s.text) + '</span>' : '')).join('');
		h += radio('new', '<b>Other:</b> suggest your own') + "<div class='other' id='dother' hidden><label>Short title <input type='text' id='dotitle' maxlength='60' placeholder='for example Lower the stirring speed instead'> <span class='meta' id='docount'>0 / 60</span></label><label>More detail (optional) <textarea id='dotext' maxlength='600' rows='3'></textarea></label></div>";
		h += "<div class='row'><button type='submit' class='pri' id='dsubmit'>" + (poll.myChoice ? 'Change my vote' : 'Vote') + "</button><span class='meta' id='dmsg' aria-live='polite'>" + (poll.myChoice ? 'Your vote: ' + esc(choiceLabel(poll.myChoice)) : '') + '</span></div></fieldset></form>';
		h += "<h3>Results</h3><div id='dres'>" + resultsHtml() + '</div></div>';
		box.innerHTML = h;
		wire();
	}

	function wire() {
		const $ = (id) => document.getElementById(id);
		const other = () => { const sel = document.querySelector('input[name=dchoice]:checked'); $('dother').hidden = !(sel && sel.value === 'new'); };
		document.querySelectorAll('input[name=dchoice]').forEach((r) => r.addEventListener('change', other));
		if ($('dotitle')) $('dotitle').addEventListener('input', () => { $('docount').textContent = [...$('dotitle').value].length + ' / 60'; });
		$('dvote').addEventListener('submit', async (e) => {
			e.preventDefault();
			const sel = document.querySelector('input[name=dchoice]:checked');
			if (!sel) { $('dmsg').textContent = 'Choose an answer first.'; return; }
			const body = { poll: poll.id };
			if (sel.value === 'new') {
				const title = $('dotitle').value.trim();
				if (title.length < 3) { $('dmsg').textContent = 'Give your suggestion a short title.'; $('dotitle').focus(); return; }
				body.other = { title, text: $('dotext').value };
			} else body.choice = sel.value;
			$('dsubmit').disabled = true;
			try { poll = (await call('vote', { method: 'POST', body })).poll; render(); document.getElementById('dmsg').textContent = 'Saved. Your vote: ' + choiceLabel(poll.myChoice); }
			catch (err) { $('dmsg').textContent = err.message; $('dsubmit').disabled = false; }
		});
		if ($('dname')) $('dname').addEventListener('submit', async (e) => {
			e.preventDefault();
			try { const r = await call('name', { method: 'POST', body: { name: $('dnamein').value } }); me.name = r.name; render(); location.reload(); }
			catch (err) { $('dnamemsg').textContent = err.message; }
		});
		if ($('dtopicsave')) $('dtopicsave').addEventListener('click', async () => {
			try { poll = (await call('poll', { method: 'POST', body: { poll: poll.id, forumTopic: $('dtopic').value.trim() || null } })).poll; forum = null; render(); loadForum(); }
			catch (err) { $('dadmmsg').textContent = err.message; }
		});
		if ($('dclose')) $('dclose').addEventListener('click', async () => {
			try { poll = (await call('poll', { method: 'POST', body: { poll: poll.id, status: poll.status === 'open' ? 'closed' : 'open' } })).poll; render(); }
			catch (err) { $('dadmmsg').textContent = err.message; }
		});
	}

	async function loadForum() {
		if (!poll || !poll.forumTopic) return;
		try { forum = await call('forum?' + q({ poll: poll.id })); } catch (e) { forum = { error: e.message }; }
		render();
	}

	async function start() {
		me = await mePromise;
		if (me.error) {
			const msg = me.error.status === 401 ? 'Please sign in to see saved stories and to vote.' : 'Saved stories and the vote could not be loaded: ' + me.error.message;
			const s = document.getElementById('dbmsg'); if (s) s.textContent = msg;
			return;
		}
		if (me.ownerError && ROUTE.owner) { const s = document.getElementById('dbmsg'); if (s) s.textContent = me.ownerError; }
		if (!ROUTE.exp && !ROUTE.owner) return;
		if (ROUTE.start && window.DSP_WRITEUP) return; // the starting page has no vote (the experiment admin's is on their write-up)
		try { poll = (await call('poll?' + q({ exp: expForMe, owner: ROUTE.owner }))).poll; } catch (e) { poll = null; }
		if (!poll) return;
		const p = await user.profiles([me.ownerId]).catch(() => ({}));
		ownerName = (p[me.ownerId] && p[me.ownerId].name) || ROUTE.owner;
		render();
		loadForum();
		if (window.DSP_WRITEUP || (atLast && atLast.author === me.ownerId)) show(false);
		setInterval(async () => {
			if (!shown || document.visibilityState !== 'visible') return;
			try { const fresh = (await call('poll?' + q({ exp: expForMe, owner: ROUTE.owner }))).poll; const typing = document.activeElement && /input|textarea/i.test(document.activeElement.tagName) && el().contains(document.activeElement);
				if (fresh && !typing && JSON.stringify(fresh) !== JSON.stringify(poll)) { poll = fresh; render(); } } catch (e) {}
		}, POLL_MS);
		if (location.hash === '#decide') show(true);
	}

	function show(scroll) {
		const box = el(); if (!box || !poll) return;
		box.hidden = false; shown = true;
		if (scroll) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
	}

	window.DSP_DECIDE = {
		ready: (story) => !!poll && !!me && story && story.author === me.ownerId,
		show,
		step(story, i) { atLast = story && i >= (story.steps || []).length - 1 ? story : null; if (poll && me && story && story.author === me.ownerId && i >= (story.steps || []).length - 1) show(false); },
	};

	const css = `
.decide{border-top:1px solid var(--rule);background:var(--paper)}
.decide .dwrap{max-width:900px}
.decide h3{font-size:18px;margin:26px 0 8px}
.decide .hyp{margin:0;padding:6px 18px;border-left:4px solid var(--car);background:var(--bg);font-size:18px}
.decide .posts{list-style:none;padding:0;margin:0;display:grid;gap:10px}
.decide .post{background:var(--bg);border:1px solid var(--rule);border-radius:6px;padding:8px 14px}
.decide .post p{margin:6px 0;overflow-wrap:anywhere}
.decide .opts{border:0;padding:0;margin:0;display:grid;gap:8px}
.decide .vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.decide .opt{display:block;background:var(--bg);border:1px solid var(--rule);border-radius:6px;padding:8px 12px;cursor:pointer}
.decide .opt:has(input:checked){border-color:var(--pru);box-shadow:0 0 0 1px var(--pru)}
.decide .stext{display:block;color:var(--ink2);font-size:14px;margin:4px 0 0 24px;white-space:pre-line}
.decide .other{display:grid;gap:8px;padding:4px 0 4px 24px}
.decide .other input,.decide .other textarea,.decide .namef input,.decide .admin input{width:100%;max-width:520px;font:inherit;padding:6px 8px;border:1px solid var(--rule);border-radius:4px;background:var(--bg);color:var(--ink)}
.decide .other label,.decide .namef label{display:grid;gap:4px}
.decide .closed{color:var(--car);font-weight:600}
.decide .rgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:18px}
.decide .rcol h4{margin:0 0 8px;font-size:16px}
.decide .rlist{list-style:none;padding:0;margin:0;display:grid;gap:8px;font-size:14px}
.decide .rl{display:flex;justify-content:space-between;gap:10px}
.decide .rl b{white-space:nowrap;font-variant-numeric:tabular-nums}
.decide .rb{height:8px;background:var(--rule);border-radius:4px;overflow:hidden}
.decide .rb span{display:block;height:100%;background:var(--pru)}
.decide .rcol[data-role=viewer] .rb span{background:var(--s90)}
.decide .admin{margin:14px 0;padding:8px 12px;border:1px dashed var(--rule);border-radius:6px}
.decide .admin .row{margin-top:8px}`;
	const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
