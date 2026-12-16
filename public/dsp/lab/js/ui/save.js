// Save, open, share, export and import: the top bar's Save / Share buttons ('save:request', 'share:request'), a
// Reports list, an Export menu (print, CSV of every chart, report JSON), opening ?name=<name>, and importing
// Pioreactor CSV files with progress (used by the picker).

import * as R from '../core/report.js';
import { buildLines, resolveMetric, yLabel } from './chart.js';
import * as S from '../core/series.js';
import { csvRow, safeComment } from '../core/csv-out.js';
import { config } from '../config.js';
import { openLogin } from './account.js';

/** Signed out on the live site: open Log in (saying why) and return true; the caller stops. */
function needLogin(why) {
	if (config.mode !== 'api' || (ctx.me && !ctx.me.guest)) return false;
	openLogin({ reason: why });
	return true;
}
import { h, clear, icon, iconButton, dialog, popover, closePopover, menu, toast, download, isPhone } from './widgets.js';

const DRAFT_KEY = 'dsp-lab:draft:v1'; // app.js autosave draft
const META_KEY = 'dsp-lab:saved:v1'; // { key } of the saved report the draft is an edit of
const NAME_RULE = '2 to 24 letters, digits, spaces, hyphens or underscores';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The page address of a saved report: ?name= locally, /DSP/reports/<name> on the server (config.js). */
export function reportUrl(name) {
	return config.reportUrl(name);
}

/** The saved-report name in the current address, or null. */
function nameInUrl() {
	return config.nameInUrl();
}

/** The address with no report name or share data. */
function plainUrl() {
	return config.reportUrl(null);
}

let ctx = null;
let saved = null; // { name, key, by, mine, author, forkedFrom, snap }
let topBtns = null;

// Zoom and pan (report.x) do not count as edits: a saved report stays "Saved" (and on the server shares by name); Save stores x.
const snapOf = (report) => JSON.stringify({ ...R.normaliseReport(report), x: null });
const isClean = () => !!saved && snapOf(ctx.report()) === saved.snap;

function readJson(key) {
	try {
		const raw = localStorage.getItem(key);
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
}
function writeJson(key, v) {
	try {
		if (v === null) localStorage.removeItem(key);
		else localStorage.setItem(key, JSON.stringify(v));
	} catch {
		// Storage blocked: only the "edits are back" offer is lost.
	}
}

function when(ms) {
	if (!Number.isFinite(ms)) return '';
	const d = new Date(ms);
	const p = (k) => String(k).padStart(2, '0');
	const sameYear = d.getFullYear() === new Date().getFullYear();
	return `${d.getDate()} ${MONTHS[d.getMonth()]}${sameYear ? '' : ' ' + d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** A file-name-safe stem from the report title. */
function fileStem() {
	const t = ctx.report().title || (saved && saved.name) || 'report';
	return (t.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'report').slice(0, 60);
}

// ---------- status and the top bar ----------

function setSaved(s) {
	saved = s;
	writeJson(META_KEY, s ? { key: s.key } : null);
	paintStatus();
	paintForkedFrom();
}

/** One line over the report: "Forked from <name> by <person>", the name a link while the original exists. */
function paintForkedFrom() {
	const main = document.querySelector('main');
	let el = document.querySelector('.ls-forked');
	const f = saved && saved.forkedFrom;
	if (!f) {
		if (el) el.remove();
		return;
	}
	if (!el && main) {
		el = h('p', { class: 'ls-forked' });
		main.prepend(el);
	}
	if (!el) return;
	clear(el).append(icon('fork', 14), h('span', null, 'Forked from ', f.live ? h('a', { href: reportUrl(f.name) }, f.name) : f.name, f.by ? ` by ${f.by}` : ''));
}

function paintStatus() {
	if (!ctx) return;
	// No status words in the top bar: the Save icon says it. AMYBO blue while there are changes not yet saved (or a new
	// report not yet saved at all), quiet once everything is saved. On someone else's report it becomes Fork.
	const hasRuns = ctx.report().runs.length > 0;
	const others = !!saved && !saved.mine;
	const dirty = hasRuns && !others && !isClean();
	let text = 'Not saved yet';
	if (others) text = `${saved.by}’s report: fork it to keep your own copy`;
	else if (saved) text = isClean() ? `Saved as “${saved.name}”` : `Changes to “${saved.name}” not saved yet`;
	ctx.emit('status', text);
	const btn = document.querySelector('.top-actions .ib-save');
	if (btn) {
		btn.hidden = others;
		btn.classList.toggle('is-dirty', dirty);
		const t = !hasRuns ? 'Save (add an experiment first)' : dirty ? (saved ? `Save changes to “${saved.name}”` : 'Save this report') : `Saved as “${saved ? saved.name : ''}”`;
		btn.title = t;
		btn.setAttribute('aria-label', t);
	}
	if (topBtns) {
		topBtns.fork.hidden = !others;
		topBtns.fork.title = others ? `Fork: make your own copy of “${saved.name}”` : 'Fork';
		topBtns.fork.setAttribute('aria-label', topBtns.fork.title);
	}
}

function reportsIcon() {
	const svg = h('svg:svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true', focusable: 'false', class: 'icon' });
	svg.append(h('svg:path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linejoin': 'round' }));
	return svg;
}

function exportItems() {
	const hasRuns = ctx.report().runs.length > 0;
	return [
		{ label: 'Print or save as PDF', icon: 'download', disabled: !hasRuns, onSelect: printReport },
		{ label: 'Download data (CSV)', icon: 'table', disabled: !hasRuns, onSelect: downloadCsv },
		{ label: 'Download report (JSON)', icon: 'note', onSelect: downloadJson },
	];
}

function buildTopBar() {
	const actions = document.querySelector('.top-actions');
	const share = actions && [...actions.children].find((n) => n.getAttribute('title') === 'Share');
	if (!actions) return;
	const reports = h('button', { type: 'button', class: 'ib ls-desk', title: 'Saved reports', 'aria-label': 'Saved reports', 'aria-haspopup': 'dialog', onclick: openReports }, reportsIcon());
	const exp = h('button', { type: 'button', class: 'ib ls-desk', title: 'Export: print, PDF, CSV or JSON', 'aria-label': 'Export', 'aria-haspopup': 'menu' }, icon('download'));
	exp.addEventListener('click', () => menu(exp, exportItems(), { label: 'Export' }));
	const more = h('button', { type: 'button', class: 'ib ls-phone', 'aria-label': 'More', title: 'More', 'aria-haspopup': 'menu' }, icon('more'));
	more.addEventListener('click', () => {
		const redo = actions.querySelector('[aria-label^="Redo"]');
		const theme = actions.querySelector('[aria-label^="Theme"]');
		menu(more, [
			{ label: 'Saved reports', onSelect: openReports },
			{ label: 'Redo', icon: 'redo', disabled: !redo || redo.disabled, onSelect: () => redo && redo.click() },
			{ label: theme ? theme.getAttribute('aria-label') : 'Theme', icon: 'auto', onSelect: () => theme && theme.click(), keepFocus: true },
			'sep',
			{ group: 'Export', items: exportItems() },
		], { label: 'More' });
	});
	// On someone else's report the Save icon turns into Fork (same place).
	const fork = h('button', { type: 'button', class: 'ib ls-fork is-dirty', 'aria-label': 'Fork', hidden: true, onclick: () => forkReport() }, icon('fork'));
	const saveBtn = actions.querySelector('.ib-save');
	if (saveBtn) saveBtn.after(fork);
	const dot = h('span', { hidden: true });
	actions.insertBefore(reports, share || actions.firstChild);
	actions.insertBefore(exp, share || actions.firstChild);
	actions.insertBefore(more, share ? share.nextSibling : null);
	document.querySelector('.top').classList.add('has-logsave');
	exp.disabled = !ctx.report().runs.length;
	topBtns = { reports, exp, more, dot, fork };
}

// ---------- save ----------

/** A name suggestion from the title, else the runs' short labels ('leader vs worker1'), cut at a word boundary. */
function suggestName(base) {
	const clean = (str) => {
		const t = String(str || '').replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim();
		if (t.length <= 24) return t;
		const cut = t.slice(0, 25);
		const sp = cut.lastIndexOf(' ');
		return (sp >= 2 ? cut.slice(0, sp) : t.slice(0, 24)).trim();
	};
	let s = clean(base !== undefined ? base : ctx.report().title);
	if (s.length < 2) {
		const ids = ctx.report().runs.map((r) => r.id);
		const names = ids.map((id) => (ctx.shortName ? ctx.shortName(id) : ctx.nameOf(id)));
		s = clean(names.slice(0, 3).join(' vs '));
		if (s.length < 2 && names.length) s = clean(names[0]);
	}
	return s.length >= 2 ? s : '';
}

async function save() {
	if (needLogin('Log in to save this report')) return;
	if (!ctx.report().runs.length) {
		toast('Add an experiment first');
		return;
	}
	if (saved && !saved.mine) {
		forkReport();
		return;
	}
	if (saved && saved.mine) {
		try {
			await ctx.store.saveReport(saved.name, ctx.report());
			setSaved({ ...saved, snap: snapOf(ctx.report()) });
			writeJson(DRAFT_KEY, { at: Date.now(), report: ctx.report(), savedKey: saved.key });
			ctx.announce(`Saved “${saved.name}”`);
			if (isPhone()) toast('Saved', { ms: 2000 });
		} catch (e) {
			toast(errorText(e));
		}
		return;
	}
	nameDialog(suggestName());
}

// ---------- fork ----------

let forking = false;

/**
 * Fork the open saved report (anyone's, my own too) into a new report of mine, "<name> copy", which opens ready to edit.
 * Edits not yet saved go into the copy; the original stays exactly as it was saved.
 */
async function forkReport() {
	if (needLogin('Log in to keep your own copy of this report')) return;
	if (!saved || forking || !ctx.store.forkReport) return;
	forking = true;
	if (topBtns) topBtns.fork.disabled = true;
	const edits = isClean() ? null : ctx.report();
	try {
		const res = await ctx.store.forkReport(saved.author, saved.key);
		if (edits) {
			const copy = await ctx.store.getReport(res.key);
			await ctx.store.saveReport(res.name, { ...edits, title: copy ? copy.report.title : edits.title });
		}
		if (await openNamed(res.key)) {
			writeJson(DRAFT_KEY, { at: Date.now(), report: ctx.report(), savedKey: res.key });
			toast(`Your copy: “${res.name}”`, { ms: 3000 });
			ctx.announce(`Forked as “${res.name}”. It is yours to edit.`);
		}
	} catch (e) {
		toast(e && e.code === 'not_found' ? 'That report no longer exists' : errorText(e));
	} finally {
		forking = false;
		if (topBtns) topBtns.fork.disabled = false;
	}
}

function errorText(e) {
	const code = e && e.code;
	if (code === 'sign_in') return 'Sign in to save';
	if (code === 'name_taken') return 'That name is taken';
	if (code === 'bad_name') return `Use ${NAME_RULE}`;
	if (code === 'network') return 'Could not reach the server. Try again';
	if (code === 'need_name') return 'Choose the name others will see first';
	if (code === 'quota_exceeded') return (e && e.message) || 'Too much saved: delete some old reports first';
	return (e && e.message) || 'Could not save';
}

function nameDialog(suggestion) {
	const copying = !!saved && !saved.mine;
	const input = h('input', { type: 'text', class: 'inp', id: 'ls-name', value: suggestion, maxlength: 40, autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'ls-name-msg' });
	const msg = h('p', { class: 'ls-msg', id: 'ls-name-msg', 'aria-live': 'polite' });
	const where = h('p', { class: 'ls-where' });
	const ok = h('button', { type: 'submit', class: 'btn btn-primary' }, copying ? 'Save copy' : 'Save');
	const cancel = h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => dlg.close() }, 'Cancel');
	const form = h('form', { class: 'ls-form', novalidate: true },
		h('label', { class: 'field', for: 'ls-name' }, 'Name'), input, msg, where,
		h('div', { class: 'ls-actions' }, cancel, ok));
	const dlg = dialog(copying ? 'Save a copy' : 'Save report', form, { cls: 'ls-dlg' });
	let existing = new Map();
	ctx.store.listReports().then((list) => {
		existing = new Map(list.map((r) => [r.key, r]));
		check();
	}, () => {});
	const check = () => {
		const v = input.value;
		const c = R.cleanName(v);
		msg.className = 'ls-msg';
		where.textContent = '';
		input.removeAttribute('aria-invalid');
		if (!v.trim()) {
			msg.textContent = NAME_RULE;
			ok.disabled = true;
			return null;
		}
		if (!c) {
			msg.textContent = `Use ${NAME_RULE}`;
			msg.classList.add('is-bad');
			input.setAttribute('aria-invalid', 'true');
			ok.disabled = true;
			return null;
		}
		const ex = existing.get(c.key);
		if (ex && !ex.mine) {
			msg.textContent = 'That name is taken';
			msg.classList.add('is-bad');
			input.setAttribute('aria-invalid', 'true');
			ok.disabled = true;
			return null;
		}
		msg.textContent = ex ? `Replaces your report “${ex.name}”` : '';
		if (ex) msg.classList.add('is-warn');
		where.append('Link: ', h('span', { class: 'ls-path' }, decodeURIComponent(new URL(reportUrl(c.name), location.href).href.replace(/^https?:\/\//, ''))));
		ok.disabled = false;
		return c;
	};
	input.addEventListener('input', check);
	form.addEventListener('submit', async (e) => {
		e.preventDefault();
		const c = check();
		if (!c) {
			input.focus();
			return;
		}
		ok.disabled = true;
		try {
			let report = ctx.report();
			if (!report.title) {
				report = { ...report, title: c.name };
				ctx.commit(report);
			}
			const res = await ctx.store.saveReport(c.name, report);
			setSaved({ name: res.name, key: res.key, by: (ctx.me && (ctx.me.name || ctx.me.id)) || 'You', mine: true, author: (ctx.me && ctx.me.id) || 'local', forkedFrom: null, snap: snapOf(report) });
			// The draft now equals the saved report: tag it so a reload opens the report clean.
			writeJson(DRAFT_KEY, { at: Date.now(), report: ctx.report(), savedKey: res.key });
			window.history.replaceState(null, '', reportUrl(res.name));
			dlg.close();
			toast(`Saved as “${res.name}”`, { ms: 3000 });
		} catch (err) {
			msg.textContent = errorText(err);
			msg.className = 'ls-msg is-bad';
			input.setAttribute('aria-invalid', 'true');
			ok.disabled = false;
		}
	});
	check();
	input.focus();
	input.select();
}

// ---------- open ----------

async function openNamed(name, { fromUrl = false } = {}) {
	let got = null;
	try {
		got = await ctx.store.getReport(name);
	} catch (e) {
		toast(errorText(e));
		return false;
	}
	if (!got) {
		if (fromUrl) window.history.replaceState(null, '', plainUrl());
		toast(`No saved report called “${name}”`);
		return false;
	}
	const key = R.cleanName(got.name) ? R.cleanName(got.name).key : String(name).toLowerCase();
	const snap = snapOf(got.report);
	const draft = readJson(DRAFT_KEY);
	// Only the draft made from THIS saved report (tagged with its key when written) comes back, and only if it differs.
	const draftReport = fromUrl && draft && draft.report && draft.savedKey === key ? R.normaliseReport(draft.report) : null;
	const s = { name: got.name, key, by: got.by || 'someone', mine: got.mine !== false, author: got.author || null, forkedFrom: got.forkedFrom || null, snap };
	if (draftReport && snapOf(draftReport) !== snap && draftReport.runs.length) {
		ctx.load(draftReport);
		setSaved(s);
		toast('Your unsaved edits are back', { actions: [{ label: 'Discard', onClick: () => { ctx.load(got.report); paintStatus(); } }] });
	} else {
		ctx.load(got.report);
		setSaved(s);
	}
	window.history.replaceState(null, '', reportUrl(got.name));
	return true;
}

function openReports() {
	const body = h('div', { class: 'ls-reports' });
	const listEl = h('ul', { class: 'ls-list', 'aria-label': 'Saved reports' });
	const newBtn = h('button', { type: 'button', class: 'btn btn-sm' }, icon('plus', 16), 'New report');
	body.append(h('div', { class: 'ls-bar' }, newBtn), listEl);
	const dlg = dialog('Reports', body, { cls: 'ls-dlg' });
	newBtn.addEventListener('click', () => {
		dlg.close();
		replaceWith(() => {
			ctx.load(R.newReport());
			setSaved(null);
			window.history.replaceState(null, '', plainUrl());
		});
	});
	listEl.append(h('li', { class: 'ls-empty' }, 'Loading…'));
	const asks = h('div', { class: 'ls-asks' });
	body.insertBefore(asks, listEl);
	let masters = {};
	let lastList = [];
	const hasMasters = typeof ctx.store.masters === 'function';
	const meId = ctx.me ? ctx.me.id : null;
	const admin = !!(ctx.me && ctx.me.admin);
	const runName = (id) => ((ctx.catalogue() || []).find((e) => e.id === id) || {}).label || id.split('/').pop().toUpperCase();
	const change = async (bodyIn, done) => {
		try {
			masters = await ctx.store.masterChange(bodyIn);
			if (done) toast(done);
		} catch (e) {
			toast(errorText(e));
		}
		paint(lastList);
	};
	// Hand-overs waiting for me: Accept or Decline.
	const paintAsks = () => {
		clear(asks);
		for (const [run, m] of Object.entries(masters)) {
			if (m.transferTo !== meId) continue;
			asks.append(h('p', { class: 'ls-ask' }, `You are asked to take over the master report of ${runName(run)}. `,
				h('button', { type: 'button', class: 'btn btn-sm btn-primary', onclick: () => change({ op: 'accept', run }, `You now own the master report of ${runName(run)}`) }, 'Accept'), ' ',
				h('button', { type: 'button', class: 'btn btn-sm', onclick: () => change({ op: 'decline', run }) }, 'Decline')));
		}
	};
	/** The master-report controls for one saved report. */
	const ownership = (r) => {
		if (!hasMasters || !meId) return [];
		const out = [];
		for (const run of r.runs || []) {
			const m = masters[run];
			const isMaster = m && m.author === r.author && m.key === r.key;
			if (isMaster) out.push(h('span', { class: 'tag tag-master', title: `The report ${runName(run)} opens with` }, `Master: ${runName(run)}`));
			const canSet = m ? m.owner === meId : admin;
			if (!isMaster && canSet && (r.mine || !r.noPull)) {
				out.push(iconButton('pull', r.mine ? `Make this the master report of ${runName(run)}` : `Pull: make ${r.by}’s report the master of ${runName(run)}`,
					() => change({ op: 'set', run, author: r.author, key: r.key }, `Master report of ${runName(run)}: “${r.name}”`), { cls: 'ls-del' }));
			}
			if (m && m.owner === meId && !r.mine) {
				const asked = m.transferTo === r.author;
				out.push(iconButton('handover', asked ? `Cancel asking ${r.by} to take over ${runName(run)}` : `Ask ${r.by} to take over the master report of ${runName(run)}`,
					() => change(asked ? { op: 'cancel', run } : { op: 'request', run, to: r.author }, asked ? 'Hand-over cancelled' : `${r.by} has been asked; they must accept`), { cls: `ls-del ${asked ? 'is-on' : ''}` }));
			}
		}
		if (r.mine && typeof ctx.store.setNoPull === 'function') {
			const b = iconButton(r.noPull ? 'lock' : 'unlock', r.noPull ? '“No pull”: the master’s owner cannot make this the master. Click to allow' : 'Allow pulls: the master’s owner may make this the master. Click for “no pull”', async () => {
				try {
					await ctx.store.setNoPull(r.key, !r.noPull);
				} catch (e) {
					toast(errorText(e));
				}
				lastList = await ctx.store.listReports().catch(() => lastList);
				paint(lastList);
			}, { cls: `ls-del ${r.noPull ? 'is-on' : ''}` });
			b.setAttribute('aria-pressed', String(!!r.noPull));
			out.push(b);
		}
		return out;
	};
	const paint = (list) => {
		lastList = list;
		paintAsks();
		clear(listEl);
		if (!list.length) {
			listEl.append(h('li', { class: 'ls-empty' }, 'No saved reports yet.'));
			return;
		}
		for (const r of list) {
			const current = saved && saved.key === r.key;
			const open = h('button', { type: 'button', class: 'ls-open', 'aria-current': current ? 'true' : null },
				h('span', { class: 'ls-title' }, r.title || r.name),
				h('span', { class: 'ls-meta' }, [r.title && r.title !== r.name ? r.name : null, r.mine ? null : r.by, when(r.updatedAt)].filter(Boolean).join(' · ')),
				current ? h('span', { class: 'tag' }, 'Open') : null);
			open.addEventListener('click', () => {
				dlg.close();
				if (current && isClean()) return;
				replaceWith(() => openNamed(r.key));
			});
			const del = r.mine ? iconButton('trash', `Delete “${r.name}”`, async () => {
				let full = null;
				try {
					full = await ctx.store.getReport(r.key);
					await ctx.store.deleteReport(r.key);
				} catch (e) {
					toast(errorText(e));
					return;
				}
				if (saved && saved.key === r.key) {
					setSaved(null);
					window.history.replaceState(null, '', plainUrl());
				}
				const next = await ctx.store.listReports().catch(() => []);
				paint(next);
				// Undo sits in the list: a toast would be under the modal dialog.
				const undoBtn = full ? h('button', { type: 'button', class: 'link' }, 'Undo') : null;
				const note = h('li', { class: 'ls-undo', role: 'status' }, `Deleted “${r.name}”`, undoBtn);
				listEl.prepend(note);
				if (undoBtn) {
					undoBtn.addEventListener('click', async () => {
						await ctx.store.saveReport(full.name, full.report).catch((e) => toast(errorText(e)));
						const l = await ctx.store.listReports().catch(() => []);
						paint(l);
						(listEl.querySelector('.ls-open') || newBtn).focus();
					});
					undoBtn.focus();
				} else (listEl.querySelector('.ls-open') || newBtn).focus();
			}, { cls: 'ls-del' }) : null;
			listEl.append(h('li', { class: 'ls-item' }, open, ...ownership(r), del));
		}
	};
	if (hasMasters) ctx.store.masters().then((m) => { masters = m || {}; paint(lastList); }, () => {});
	ctx.store.listReports().then(paint, (e) => {
		clear(listEl);
		listEl.append(h('li', { class: 'ls-empty' }, errorText(e)));
	});
}

/** Run `fn` (which replaces the current report); offer Undo when unsaved work was replaced. */
async function replaceWith(fn) {
	const prev = ctx.report();
	const prevSaved = saved;
	const unsaved = prev.runs.length > 0 && !isClean();
	const ok = await fn();
	if (ok === false || !unsaved) return;
	toast('Earlier report closed', { actions: [{ label: 'Undo', onClick: () => {
		ctx.load(prev);
		setSaved(prevSaved);
		window.history.replaceState(null, '', prevSaved ? reportUrl(prevSaved.name) : plainUrl());
	} }] });
}

// ---------- share ----------

// Locally a saved report lives only in this browser, so the link always carries the report itself. On the server a
// saved, unedited report shares its own address.
function shareLink() {
	if (config.mode === 'api' && isClean()) return { url: new URL(reportUrl(saved.name), location.href).href, named: true };
	const url = `${location.origin}${plainUrl()}#r=${R.encodeShare(ctx.report())}`;
	return { url, named: false };
}

async function copyText(text, input) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		try {
			input.focus();
			input.select();
			return document.execCommand('copy');
		} catch {
			return false;
		}
	}
}

function share() {
	const anchor = [...document.querySelectorAll('.top-actions .ib')].find((n) => n.getAttribute('title') === 'Share') || { x: innerWidth - 40, y: 48 };
	if (!ctx.report().runs.length) {
		toast('Add an experiment first');
		return;
	}
	const { url, named } = shareLink();
	const input = h('input', { type: 'text', class: 'inp ls-link', readonly: true, value: url, 'aria-label': 'Link', spellcheck: 'false' });
	input.addEventListener('focus', () => input.select());
	const copyBtn = h('button', { type: 'button', class: 'btn btn-primary btn-sm' }, icon('copy', 16), h('span', null, 'Copy link'));
	copyBtn.addEventListener('click', async () => {
		const ok = await copyText(url, input);
		const label = copyBtn.querySelector('span');
		label.textContent = ok ? 'Copied' : 'Select and copy';
		clear(copyBtn).append(icon(ok ? 'check' : 'copy', 16), label);
		ctx.announce(ok ? 'Link copied' : 'Copy did not work; the link is selected');
		if (!ok) input.select();
	});
	const canShare = typeof navigator.share === 'function' && isPhone();
	const sendBtn = canShare ? h('button', { type: 'button', class: 'btn btn-sm' }, icon('share', 16), 'Send') : null;
	if (sendBtn) {
		sendBtn.addEventListener('click', () => {
			navigator.share({ title: ctx.report().title || 'DSP report', url }).catch(() => {});
		});
	}
	const note = named ? 'Opens the saved report.' : 'Link carries the report itself.';
	const long = !named && url.length > 2000;
	const body = h('div', { class: 'ls-share' },
		h('h2', { class: 'ls-h' }, 'Share'),
		input,
		h('div', { class: 'ls-share-row' }, copyBtn, sendBtn),
		h('p', { class: 'ls-note' }, note, long ? ' Long link: save for a short one.' : ''));
	popover(anchor, body, { label: 'Share', cls: 'pop-share' });
	copyBtn.focus();
}

// ---------- export ----------

let printing = false;

function beginPrint() {
	if (printing) return;
	printing = true;
	fillPrintHead();
	document.documentElement.classList.add('is-printing');
	ctx.setThemeOverride('light');
}
function endPrint() {
	if (!printing) return;
	printing = false;
	document.documentElement.classList.remove('is-printing');
	ctx.setThemeOverride(null);
}

/** '9 Dec 2026' (or '9 to 12 Dec 2026' style spans via dateSpan). */
function dayText(ms) {
	const d = new Date(ms);
	return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}
function dateSpan(a, b) {
	if (!Number.isFinite(a)) return '';
	if (!Number.isFinite(b) || dayText(a) === dayText(b)) return dayText(a);
	const da = new Date(a);
	const db = new Date(b);
	if (da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth()) return `${da.getDate()} to ${dayText(b)}`;
	if (da.getFullYear() === db.getFullYear()) return `${da.getDate()} ${MONTHS[da.getMonth()]} to ${dayText(b)}`;
	return `${dayText(a)} to ${dayText(b)}`;
}

/** The printed page's heading: title, "Made <today>", one line per run (the top bar does not print). */
function fillPrintHead() {
	let el = document.querySelector('.print-head');
	const main = document.querySelector('main');
	if (!el && main) {
		el = h('div', { class: 'print-head', 'aria-hidden': 'true' });
		main.prepend(el);
	}
	if (!el) return;
	const runs = ctx.visibleRuns().map((r) => {
		const run = r.run;
		const blurb = String(run.blurb || '').replace(/\s+/g, ' ').trim();
		return h('li', { class: 'print-run' },
			h('span', { class: 'dot', style: { background: ctx.colourVar(r.ref.id) } }),
			h('b', null, ctx.nameOf(r.ref.id)),
			[run.unit, dateSpan(run.t0Ms, run.t0Ms + (run.endS || 0) * 1000), run.simulated ? 'Simulated' : ''].filter(Boolean).map((t) => h('span', { class: 'print-sep' }, ` · ${t}`)),
			blurb ? h('span', { class: 'print-blurb' }, ` · ${blurb}`) : null);
	});
	clear(el).append(
		h('p', { class: 'print-title' }, ctx.report().title || 'Untitled report'),
		h('p', { class: 'print-meta' }, `Made ${dayText(Date.now())}`),
		h('ul', { class: 'print-runs' }, runs));
}

async function printReport() {
	closePopover();
	beginPrint();
	await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
	window.print();
	// Chrome returns after the dialog; Safari may return at once and fire afterprint later.
	setTimeout(() => { if (!matchMedia('print').matches) endPrint(); }, 500);
}

function downloadCsv() {
	const rep = ctx.report();
	const charts = rep.blocks.filter((b) => b.type === 'chart');
	const [a, b] = ctx.view();
	const clock = rep.align === 'clock';
	const out = [csvRow(['chart', 'run', 'series', clock ? 'clock_utc' : 'x_hours', 'seconds_since_run_start', 'value', 'raw'])];
	const notes = [safeComment(`${rep.title || 'Untitled report'}; ${ctx.fmt.axisTitle()}; visible range ${ctx.fmt.x(a)} to ${ctx.fmt.x(b)}`)];
	charts.forEach((blk, n) => {
		const { lines, metric } = buildLines(ctx, blk);
		const label = blk.title || yLabel(blk, resolveMetric(ctx, blk));
		const name = `${n + 1} ${label}`;
		notes.push(safeComment(`chart "${name}": ${yLabel(blk, metric)}`));
		for (const l of lines) {
			const [i0, i1] = S.range(l.tr.t, a - l.offsetS, b - l.offsetS);
			const arr = l.tr.sm || l.tr.v;
			for (let i = i0; i < i1; i++) {
				const x = l.tr.t[i] + l.offsetS;
				const xs = clock ? new Date(x * 1000).toISOString() : (x / 3600).toFixed(5);
				const v = arr[i];
				const raw = l.series.v[i];
				out.push(csvRow([name, l.name, l.key, xs, l.tr.t[i].toFixed(3), v, raw], [0, 1]));
			}
		}
	});
	if (out.length === 1) {
		toast('No chart data in view');
		return;
	}
	download(new Blob([notes.join('\n') + '\n' + out.join('\n') + '\n'], { type: 'text/csv' }), `${fileStem()}-data.csv`);
}

function downloadJson() {
	const doc = { format: 'dsp-lab-report', v: 1, name: saved ? saved.name : null, report: R.normaliseReport(ctx.report()) };
	download(new Blob([JSON.stringify(doc, null, '\t') + '\n'], { type: 'application/json' }), `${fileStem()}.json`);
}

// ---------- import ----------

let importing = false;

/** Read a File as text with byte progress. */
function readText(file, onProgress) {
	return new Promise((resolve, reject) => {
		const fr = new FileReader();
		fr.onprogress = (e) => onProgress(e.loaded);
		fr.onload = () => resolve(String(fr.result || ''));
		fr.onerror = () => reject(new Error(`Could not read ${file.name || 'a file'}`));
		fr.readAsText(file);
	});
}

const EXPORT_HINT = '(CSV from Pioreactor › Export data)';

/** Why a file is not a Pioreactor export, in a few words, naming it. */
export function wrongFileText(f) {
	const name = (f && f.name) || 'That file';
	const type = (f && f.type) || '';
	if (/^image\//.test(type) || /\.(jpe?g|png|heic|heif|gif|webp|tiff?)$/i.test(name)) return `${name} is a photo, not a Pioreactor export. Add photos under Photos and video.`;
	if (/^video\//.test(type) || /\.(mp4|mov|m4v|webm|avi)$/i.test(name)) return `${name} is a video, not a Pioreactor export. Add videos under Photos and video.`;
	return `${name} is not a Pioreactor export ${EXPORT_HINT}`;
}

function plainImportError(e, files = []) {
	const m = (e && e.message) || '';
	if (/^No Pioreactor|not Pioreactor|No Pioreactor data/i.test(m)) {
		return files.length === 1 ? wrongFileText(files[0]) : `These files are not Pioreactor exports ${EXPORT_HINT}`;
	}
	if (/^Could not read/.test(m)) return m;
	return m ? m.replace(/\s*Files read:.*$/s, '') : 'Those files could not be read';
}

/** Import Pioreactor CSV files with progress; adds the runs to the report. Resolves to the new run ids ([] on failure). */
export async function importCsv(c, files, { onDone } = {}) {
	ctx = ctx || c;
	const all = [...(files || [])];
	const isCsv = (f) => /\.csv$/i.test(f.name || '') || /csv/.test(f.type || '');
	const list = all.filter(isCsv);
	const wrong = all.filter((f) => !isCsv(f));
	const wrongText = wrong.length === 1 ? wrongFileText(wrong[0]) : wrong.length ? `${wrong.length} files are not Pioreactor exports ${EXPORT_HINT}` : '';
	if (!list.length) {
		toast(wrongText || 'Choose Pioreactor CSV files', { ms: 9000 });
		return [];
	}
	if (importing) return [];
	importing = true;
	const total = list.reduce((s, f) => s + (f.size || 0), 0) || 1;
	const bar = h('progress', { max: 100, value: 0, 'aria-label': 'Import progress' });
	const text = h('span', { class: 'imp-text' }, 'Reading files');
	const box = h('div', { class: 'imp', role: 'status' }, text, bar);
	document.body.append(box);
	const frame = () => new Promise((r) => setTimeout(r, 16));
	try {
		const texts = [];
		let done = 0;
		for (const [i, f] of list.entries()) {
			text.textContent = list.length > 1 ? `Reading ${i + 1} of ${list.length}` : 'Reading';
			const t = await readText(f, (loaded) => { bar.value = Math.round(((done + loaded) / total) * 80); });
			done += f.size || 0;
			bar.value = Math.round((done / total) * 80);
			texts.push({ name: f.name || '', text: async () => t });
			await frame();
		}
		text.textContent = 'Making runs';
		bar.value = 88;
		await frame();
		await frame();
		const runs = await ctx.source.importFiles(texts);
		bar.value = 100;
		const ids = runs.map((r) => r.id);
		await ctx.refreshCatalogue().catch(() => {});
		if (onDone) onDone(ids);
		ctx.addRuns(ids.slice(0, 8));
		const memOnly = ctx.source.storage && ctx.source.storage() === 'memory';
		const said = ids.length === 1 ? 'Imported 1 run' : `Imported ${ids.length} runs`;
		const main = memOnly ? `${said}. Browser storage is off, so it lasts for this visit only` : said;
		toast(wrongText ? `${main}. ${wrongText}` : main, { ms: memOnly || wrongText ? 9000 : 3000 });
		return ids;
	} catch (e) {
		toast(plainImportError(e, list), { ms: 9000 });
		return [];
	} finally {
		box.remove();
		importing = false;
	}
}

/** Remove an imported run from this browser (and from the report). */
export async function removeImported(c, id) {
	ctx = ctx || c;
	await ctx.source.removeImport(id);
	const r = ctx.report();
	if (r.runs.some((x) => x.id === id)) ctx.commit(R.removeRun(r, id));
	await ctx.refreshCatalogue().catch(() => {});
	toast('Removed from this browser', { ms: 3000 });
}

// ---------- install ----------

/** Wire this slice into the page. */
export function install(c) {
	// An experiment opened on a blank page with a master report: that report opens instead (names are unique).
	c.on('open:master', (m) => openNamed(m.key));
	ctx = c;
	buildTopBar();
	ctx.on('save:request', () => save());
	ctx.on('share:request', () => share());
	ctx.on('report', () => paintStatus());
	window.addEventListener('beforeprint', beginPrint);
	window.addEventListener('afterprint', endPrint);
	const want = nameInUrl();
	if (want) openNamed(want, { fromUrl: true });
	else paintStatus();
}
