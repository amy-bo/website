// DSP Lab: amybo.org/DSP/reports[/<name>] is the report builder (public/dsp/lab/): several experiments compared on one
// page, statistics in plain words, photos and video placed on the charts by their timestamps, saved under a name.
// This file holds its API (/api/dsp/lab/*) and its page route; src/dsp/server.ts signs the person in and hands over.
//
//   GET  lab/index.json            more experiments for the Lab's list (R2 dsp/data/lab-index.json; empty if absent)
//   GET  lab/docs/reports|media    everyone's saved reports, or photo and clip lists: { docs: [{ id, data: { items } }] }
//   PUT  lab/docs/<coll>/<me>      my own list, checked (names unique across people; media files must be my uploads)
//   POST lab/fork { author, key }  copy anyone's saved report (my own too) into my list as "<name> copy", recording
//                                  forkedFrom { author, key, name, by }; the original is not changed
//   GET  lab/masters               the master report of each experiment: { masters: { <runId>: { author, key, owner,
//                                  transferTo?, at } } }
//   POST lab/masters { op, run, author?, key?, to? }  set (pull) the master, request / accept / decline / cancel a
//                                  hand-over of its ownership (rules: lab-core.ts masterChange)
//   GET  lab/media/<file>          an uploaded photo, clip or thumbnail (byte ranges for video)
//   PUT  lab/media/<file>          upload one of my own (u-<my id>-<random>[-t].<ext>); organisers and class students
//   DELETE lab/media/<file>        remove one of my own
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { DspError, RESERVED_VIEW_NAMES } from './core';
import { checkLabMedia, checkLabReports, cleanMasters, forkedFromByKey, forkName, forkTitle, LAB_COLLS, type LabColl, labDocJson, masterChange, MAX_MEDIA_BYTES, MAX_MEDIA_TOTAL_BYTES, ownMediaName } from './lab-core';

interface LabEnv { DB: D1Database; DSP_DATA?: R2Bucket; ZOTERO_API_KEY?: string; ZOTERO_GROUP_ID?: string }
interface LabMe { id: string; name: string | null; admin: boolean; remote: { viaCode: boolean; approved: boolean } | null }

const TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const nowIso = () => new Date().toISOString();
const typeOf = (file: string) => TYPES[(/\.([a-z0-9]+)$/.exec(file) ?? [])[1] ?? ''];
/** Who may add photos and video: the organisers and the students signed up with a class code. */
export const mayUpload = (me: LabMe) => me.admin || !!(me.remote && me.remote.approved && me.remote.viaCode);

function bucket(env: LabEnv): R2Bucket {
	if (!env.DSP_DATA) throw new DspError('The data store is not set up (DSP_DATA).', 503, 'unavailable');
	return env.DSP_DATA;
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
	if ((request.headers.get('content-type') ?? '').split(';')[0].trim() !== 'application/json') throw new DspError('Send JSON.', 415);
	const text = await request.text();
	if (text.length > 1_200_000) throw new DspError('Too large.', 413, 'quota_exceeded');
	try {
		const v = JSON.parse(text);
		if (v && typeof v === 'object' && !Array.isArray(v)) return v;
	} catch {}
	throw new DspError('Invalid JSON.');
}

/** Every person's saved reports, as stored: person id -> items. */
async function allReports(env: LabEnv): Promise<Map<string, Record<string, any>[]>> {
	const rows = await env.DB.prepare("SELECT author, data FROM dsp_lab_docs WHERE coll = 'reports'").all<{ author: string; data: string }>();
	const out = new Map<string, Record<string, any>[]>();
	for (const r of rows.results) {
		try { const items = JSON.parse(r.data).items; out.set(r.author, Array.isArray(items) ? items : []); } catch { out.set(r.author, []); }
	}
	return out;
}

/**
 * Why a new report name cannot be used, or null. A report is also a link, /DSP/<EXPERIMENT>/<name>, and that link shows a
 * person's write-up or a saved view first: so a new report may not take a public name, a saved view's name or one of the
 * site's own address names.
 */
async function linkNameClash(env: LabEnv, key: string): Promise<string | null> {
	if (RESERVED_VIEW_NAMES.has(key)) return 'is part of the site\'s own addresses';
	if (await env.DB.prepare('SELECT 1 FROM dsp_people WHERE name_key = ?').bind(key).first()) return 'is someone\'s public name';
	if (await env.DB.prepare('SELECT 1 FROM remote_applications WHERE name_key = ?').bind(key).first().catch(() => null)) return 'is someone\'s public name';
	const rows = await env.DB.prepare("SELECT data FROM dsp_docs WHERE coll = 'writeups'").all<{ data: string }>().catch(() => ({ results: [] as { data: string }[] }));
	for (const r of rows.results) {
		try {
			for (const it of JSON.parse(r.data).items ?? []) if (it && typeof it.view === 'string' && it.view.trim().replace(/\s+/g, ' ').toLowerCase() === key) return 'is a saved view\'s name';
		} catch {}
	}
	return null;
}

/** True when some saved report (anyone's) has this name key. */
export async function labReportExists(env: LabEnv, key: string): Promise<boolean> {
	for (const list of (await allReports(env)).values()) if (list.some((it) => it && it.key === key)) return true;
	return false;
}

/** One Zotero item as a reference: key, a short citation, the full endnote text, and a link (DOI, URL or Zotero). */
export function zoteroRef(key: string, d: Record<string, any>, group: string) {
	const people = Array.isArray(d.creators) ? d.creators.filter((c: any) => c && (c.lastName || c.name)) : [];
	const last = (c: any) => String(c.lastName || c.name || '').slice(0, 60);
	const authors = people.length === 0 ? '' : people.length === 1 ? last(people[0]) : people.length === 2 ? `${last(people[0])} and ${last(people[1])}` : `${last(people[0])} et al.`;
	const year = (/\b(1[5-9]\d\d|20\d\d)\b/.exec(String(d.date ?? '')) ?? [])[1] ?? '';
	const title = String(d.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
	const where = String(d.publicationTitle ?? d.publisher ?? d.websiteTitle ?? '').slice(0, 120);
	const doi = /^10\.\d{4,9}\/\S+$/.test(String(d.DOI ?? '').trim()) ? `https://doi.org/${String(d.DOI).trim()}` : '';
	const url = doi || (/^https?:\/\//.test(String(d.url ?? '')) ? String(d.url) : `https://www.zotero.org/groups/${group}/items/${key}`);
	const text = [authors && `${authors}${year ? ` (${year})` : ''}.`, title && `${title}.`, where && `${where}.`].filter(Boolean).join(' ');
	return { key, short: `${authors || title.slice(0, 40)}${year ? ` ${year}` : ''}`, text: text || title || key, url };
}

/** /api/dsp/lab/<path>: the caller (server.ts) has signed the person in and checked that writes come from the page. */
export async function labApi(env: LabEnv, request: Request, me: LabMe, path: string): Promise<Response> {
	const m = request.method;

	if (m === 'GET' && path === 'index.json') {
		const obj = env.DSP_DATA ? await env.DSP_DATA.get('dsp/data/lab-index.json') : null;
		if (!obj) return json({ experiments: [] });
		return new Response(obj.body as unknown as ReadableStream, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, max-age=300' } });
	}

	if (path.startsWith('docs/')) {
		const [coll, author] = path.slice(5).split('/') as [LabColl, string | undefined];
		if (!LAB_COLLS.includes(coll)) throw new DspError('Not found.', 404, 'not_found');
		if (m === 'GET' && !author) {
			const rows = await env.DB.prepare('SELECT author, data FROM dsp_lab_docs WHERE coll = ?').bind(coll).all<{ author: string; data: string }>();
			return json({ docs: rows.results.map((r) => ({ id: r.author, data: JSON.parse(r.data) })) });
		}
		if (m === 'PUT' && author) {
			// Only ever your own list, organisers included: a report or a photo belongs to the person who made it.
			if (author !== me.id) throw new DspError('You can change only your own reports and photos.', 403);
			if (!me.name) throw new DspError('Choose the name others will see first.', 403, 'need_name');
			const items = (await readBody(request)).items;
			let data: string;
			if (coll === 'reports') {
				const all = await allReports(env);
				const taken = new Set<string>();
				for (const [author, list] of all) if (author !== me.id) for (const it of list) if (it && typeof it.key === 'string') taken.add(it.key);
				const checked = checkLabReports(items, taken, forkedFromByKey(all.get(me.id)));
				const had = new Set((all.get(me.id) ?? []).map((it) => it && it.key));
				for (const it of checked) {
					if (had.has(it.key)) continue;
					const why = await linkNameClash(env, it.key);
					if (why) throw new DspError(`"${it.name}" ${why}; choose another name for your report.`, 409, 'name_taken');
				}
				data = labDocJson(checked.map((it) => ({ ...it, by: me.name })));
			} else {
				data = labDocJson(checkLabMedia(items, me.id).map((it) => ({ ...it, by: me.name })));
			}
			await env.DB.prepare('INSERT INTO dsp_lab_docs (coll, author, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (coll, author) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
				.bind(coll, me.id, data, nowIso()).run();
			return json({ ok: true });
		}
		throw new DspError('Not found.', 404, 'not_found');
	}

	if (path === 'fork' && m === 'POST') {
		// The same rule as saving a report (anyone signed in, with a public name), since a fork is a new report of mine.
		if (!me.name) throw new DspError('Choose the name others will see first.', 403, 'need_name');
		const body = await readBody(request);
		const author = String(body.author ?? ''), key = String(body.key ?? '').trim().toLowerCase();
		const all = await allReports(env);
		const src = (all.get(author) ?? []).find((it) => it && it.key === key);
		if (!src || typeof src.name !== 'string') throw new DspError('That report no longer exists.', 404, 'not_found');
		const taken = new Set<string>();
		for (const list of all.values()) for (const it of list) if (it && typeof it.key === 'string') taken.add(it.key);
		const c = forkName(src.name, taken);
		const forkedFrom = { author, key: src.key, name: src.name, by: typeof src.by === 'string' ? src.by : '' };
		const mine = all.get(me.id) ?? [];
		const keep = forkedFromByKey(mine).set(c.key, forkedFrom);
		const title = forkTitle(typeof src.title === 'string' ? src.title : '', src.name);
		// The copy's own title is shown on the page; the original's report object is copied, never shared or changed.
		const report = src.report && typeof src.report === 'object' && !Array.isArray(src.report) ? { ...JSON.parse(JSON.stringify(src.report)), title } : src.report;
		const item = { name: c.name, key: c.key, title, report, updatedAt: Date.now() };
		taken.clear();
		for (const [a, list] of all) if (a !== me.id) for (const it of list) if (it && typeof it.key === 'string') taken.add(it.key);
		const data = labDocJson(checkLabReports([...mine, item], taken, keep).map((it) => ({ ...it, by: me.name })));
		await env.DB.prepare('INSERT INTO dsp_lab_docs (coll, author, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (coll, author) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
			.bind('reports', me.id, data, nowIso()).run();
		return json({ ok: true, name: c.name, key: c.key, forkedFrom });
	}

	if (path === 'masters') {
		const KEY = 'dsp/data/lab-masters.json';
		const read = async () => {
			const obj = env.DSP_DATA ? await env.DSP_DATA.get(KEY) : null;
			if (!obj) return {};
			try { return cleanMasters(JSON.parse(await new Response(obj.body as unknown as ReadableStream).text())); } catch { return {}; }
		};
		if (m === 'GET') return json({ masters: await read() });
		if (m === 'POST') {
			const body = await readBody(request);
			if (!me.id) throw new DspError('Please sign in.', 401, 'sign_in');
			const all = await allReports(env);
			// Who set the experiment up (dsp_experiments.admin_id): its first master report is theirs to choose.
			const slug = String(body.run ?? '').split('/').pop()?.toLowerCase() ?? '';
			const exp = await env.DB.prepare('SELECT admin_id FROM dsp_experiments WHERE slug = ?').bind(slug).first<{ admin_id: string | null }>().catch(() => null);
			const next = masterChange(await read(), body as { op: unknown; run: unknown }, { ...me, setupBy: exp?.admin_id ?? null }, (author, key) => (all.get(author) ?? []).find((it) => it && it.key === key) as any, Date.now());
			await bucket(env).put(KEY, new TextEncoder().encode(JSON.stringify(next)), { httpMetadata: { contentType: 'application/json' } });
			return json({ ok: true, masters: next });
		}
	}

	if (path === 'zotero' && m === 'GET') {
		// Search the AMYBO Zotero group for a reference (title, creators, year, DOI, URL). The key, if the group needs
		// one, is a server secret (ZOTERO_API_KEY) and never reaches the page.
		if (!me.id) throw new DspError('Please sign in.', 401, 'sign_in');
		const q = (new URL(request.url).searchParams.get('q') ?? '').trim().slice(0, 100);
		if (q.length < 2) return json({ items: [] });
		const group = /^\d{1,12}$/.test(env.ZOTERO_GROUP_ID ?? '') ? env.ZOTERO_GROUP_ID : '6719845';
		const headers: Record<string, string> = { 'Zotero-API-Version': '3' };
		if (env.ZOTERO_API_KEY) headers['Zotero-API-Key'] = env.ZOTERO_API_KEY;
		const res = await fetch(`https://api.zotero.org/groups/${group}/items/top?format=json&limit=15&q=${encodeURIComponent(q)}`, { headers });
		if (res.status === 403 || res.status === 401) throw new DspError('The AMYBO Zotero library needs a read key on the server (ZOTERO_API_KEY).', 503, 'unavailable');
		if (!res.ok) throw new DspError('Zotero did not answer; try again.', 502, 'unavailable');
		const list = (await res.json()) as { key: string; data: Record<string, any> }[];
		return json({ items: list.map((it) => zoteroRef(it.key, it.data, group as string)) });
	}

	if (path.startsWith('media/')) {
		const file = path.slice(6);
		const type = typeOf(file);
		if (!type || !/^u-u[a-z0-9]{1,20}-[a-z0-9]{6,12}(-t)?\.[a-z0-9]{3,4}$/.test(file)) throw new DspError('Not found.', 404, 'not_found');
		const key = `dsp/media/${file}`;
		const r2 = bucket(env);

		if (m === 'GET') {
			// attachment for anything a browser might run; pictures and clips are shown in the page.
			const headers: Record<string, string> = { 'content-type': type, 'cache-control': 'private, max-age=86400', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" };
			const want = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
			if (want && (want[1] || want[2])) {
				const head = await r2.head(key);
				if (!head) throw new DspError('Not found.', 404, 'not_found');
				const size = head.size;
				const start = want[1] ? Number(want[1]) : Math.max(0, size - Number(want[2]));
				const end = want[1] && want[2] ? Math.min(Number(want[2]), size - 1) : size - 1;
				if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
				const part = await r2.get(key, { range: { offset: start, length: end - start + 1 } });
				if (!part) throw new DspError('Not found.', 404, 'not_found');
				return new Response(part.body as unknown as ReadableStream, { status: 206, headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
			}
			const obj = await r2.get(key);
			if (!obj) throw new DspError('Not found.', 404, 'not_found');
			return new Response(obj.body as unknown as ReadableStream, { headers: { ...headers, 'content-length': String(obj.size), etag: obj.httpEtag } });
		}

		if (!ownMediaName(file, me.id)) throw new DspError('You can change only your own photos and clips.', 403);
		if (m === 'PUT') {
			if (!mayUpload(me)) throw new DspError('Only the organisers and the class can add photos and video here.', 403, 'no_upload');
			if (!me.name) throw new DspError('Choose the name others will see first.', 403, 'need_name');
			const tooBig = () => new DspError(`Too large: ${Math.round(MAX_MEDIA_BYTES / 1e6)} MB at most for one file.`, 413, 'quota_exceeded');
			if (Number(request.headers.get('content-length') ?? '0') > MAX_MEDIA_BYTES) throw tooBig();
			const bytes = await request.arrayBuffer();
			if (bytes.byteLength > MAX_MEDIA_BYTES) throw tooBig();
			if (!bytes.byteLength) throw new DspError('That file is empty.');
			// Everything this person keeps, so one account cannot fill the bucket.
			let total = bytes.byteLength, cursor: string | undefined;
			do {
				const page = await r2.list({ prefix: `dsp/media/u-${me.id}-`, cursor });
				for (const o of page.objects) if (o.key !== key) total += o.size;
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
			if (total > MAX_MEDIA_TOTAL_BYTES) throw new DspError('Your photos and clips have reached the space allowed; delete some first.', 413, 'quota_exceeded');
			await r2.put(key, bytes, { httpMetadata: { contentType: type } });
			return json({ ok: true, name: file, size: bytes.byteLength });
		}
		if (m === 'DELETE') {
			await r2.delete(key);
			return json({ ok: true });
		}
	}

	throw new DspError('Not found.', 404, 'not_found');
}

/**
 * The report builder page, public/dsp/lab/index.html, told which saved report to open and, at /DSP/<EXPERIMENT>, which
 * experiment it is about (it opens with that experiment chosen, and saves its reports at /DSP/<EXPERIMENT>/<name>).
 * At /DSP/ an old explorer link (a #hash or ?embed) is sent on to the explorer, /dsp/explorer.
 */
export async function labHtml(
	url: URL,
	assets: { fetch: (r: Request | string) => Promise<Response> },
	boot: { name: string | null; exp?: string },
	{ explorerLinks = false } = {},
): Promise<Response> {
	const page = await assets.fetch(new Request(new URL('/dsp/lab/index.html', url)));
	if (!page.ok) return new Response('Not found', { status: 404 });
	const data = { mode: 'api', name: boot.name, ...(boot.exp ? { exp: boot.exp } : {}) };
	const old = explorerLinks
		? '<script>if(/[?&]embed\\b/.test(location.search)||(location.hash.length>1&&!/^#r=/.test(location.hash)))location.replace("/dsp/explorer"+location.search+location.hash)</script>'
		: '';
	const boot1 = `<base href="/dsp/lab/">${old}<script>window.DSP_LAB=${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
	const html = (await page.text()).replace('<!--DSP_LAB-->', boot1);
	return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

/**
 * /DSP, /DSP/ (the experiments page: the report builder's chooser), /DSP/reports and /DSP/reports/<name> (any case):
 * the report builder page. Returns undefined for any other address, and null for the Lab's own files (served as they are).
 */
export async function labPage(
	request: Request,
	assets: { fetch: (r: Request | string) => Promise<Response> },
	signedIn: () => Promise<boolean>,
): Promise<Response | null | undefined> {
	const url = new URL(request.url);
	if (/^\/dsp\/lab(\/|$)/i.test(url.pathname)) return null;
	const home = /^\/dsp\/?$/i.test(url.pathname);
	const m = /^\/dsp\/reports(?:\/([^/.]{1,80}))?\/?$/i.exec(url.pathname);
	if ((!m && !home) || request.method !== 'GET') return undefined;
	if (!(await signedIn())) return new Response('Please sign in (Cloudflare Access).', { status: 401 });
	let name: string | null = null;
	try { name = m && m[1] ? decodeURIComponent(m[1]) : null; } catch { return new Response('Not found', { status: 404 }); }
	if (name && !/^[\p{L}\p{N} _-]{1,24}$/u.test(name)) return new Response('Not found', { status: 404 });
	return labHtml(url, assets, { name }, { explorerLinks: home });
}
