// DSP story pages: amybo.org/DSP/<EXPERIMENT>/<Name> plays that person's story for that experiment, ending with their
// hypothesis, the forum thread about it and a vote. The page is public/dsp/index.html (the claude.ai DSP v3 page, ported);
// its saved views, notes and stories, the vote and the forum thread come from /api/dsp/* here.
//
// Sign-in: the whole of /dsp and /api/dsp sits behind its own Cloudflare Access application ("AMYBO DSP", anyone with an
// email address, one-time PIN). Every call checks the Access token again (DSP_ACCESS_AUD), so the code never relies on
// the policy alone. No email address is stored: people are keyed by the SHA-256 of their address, as on the Pis.
//
// Roles per experiment: owners are the people signed up to its Remote course with the class code (for GLAS26DEC, the
// Glasgow students) and the admins (ADMIN_EMAILS); everyone else signed in is a viewer.
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import {
	checkDoc, checkName, checkSuggestion, cleanSlug, type Coll, COLLS, DspError, nameKey, parseOptions, parseTopic, type Role, tally, topicId,
	checkRanking, rankTally, splitRanking,
} from './core';

export interface DspEnv {
	DB: D1Database;
	/** The experiments' data files (index.json, exp/<slug>.json) under the key prefix dsp/data/. */
	DSP_DATA?: R2Bucket;
	ADMIN_EMAILS?: string;
	DEV_MODE?: string;
	ACCESS_TEAM_DOMAIN?: string;
	/** AUD tag of the "AMYBO DSP" Access application (not the admin pages' one). */
	DSP_ACCESS_AUD?: string;
	/** Local tests only: the Access keys, as for the admin tests. */
	ACCESS_JWKS_JSON?: string;
	/** Local tests only (ignored unless DEV_MODE is "true"): a stand-in for forum.amybo.org. */
	DSP_FORUM_BASE?: string;
}
type Ctx = EventContext<DspEnv, string, Record<string, unknown>>;

export const FORUM = 'https://forum.amybo.org';
/** Media a write-up may show (served from the private bucket). The model pages are AMYBO's own self-contained three.js pages. */
const MEDIA: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', html: 'text/html; charset=utf-8' };
const isDev = (env: DspEnv) => env.DEV_MODE === 'true';
const isLocal = (request: Request) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(request.url).hostname);
const forumBase = (env: DspEnv) => (isDev(env) && env.DSP_FORUM_BASE ? env.DSP_FORUM_BASE.replace(/\/$/, '') : FORUM);
const nowIso = () => new Date().toISOString();
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

// ---------- sign-in ----------

const b64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
interface Jwk { kid: string; kty: string; n: string; e: string }
let jwks: { url: string; keys: Jwk[]; at: number } | null = null;
async function accessKeys(env: DspEnv, force = false): Promise<Jwk[]> {
	if (isDev(env) && env.ACCESS_JWKS_JSON) return (JSON.parse(env.ACCESS_JWKS_JSON) as { keys: Jwk[] }).keys;
	const team = (env.ACCESS_TEAM_DOMAIN ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
	if (!team) return [];
	const url = `https://${team}/cdn-cgi/access/certs`;
	if (jwks && jwks.url === url && Date.now() - jwks.at < (force ? 60_000 : 3600_000)) return jwks.keys;
	const res = await fetch(url).catch(() => null);
	if (!res?.ok) return jwks?.keys ?? [];
	jwks = { url, keys: ((await res.json()) as { keys: Jwk[] }).keys, at: Date.now() };
	return jwks.keys;
}
const cookie = (request: Request, name: string) => {
	for (const part of (request.headers.get('cookie') ?? '').split(';')) {
		const i = part.indexOf('=');
		if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
	}
	return null;
};

/** The signed-in person's email address (lower case), or null. */
export async function signedInEmail(env: DspEnv, request: Request): Promise<string | null> {
	// Local development: a cookie says who you are (dsp_dev_email), so owners and viewers can be tried side by side.
	if (isDev(env) && !env.ACCESS_JWKS_JSON && isLocal(request)) {
		const who = cookie(request, 'dsp_dev_email') ?? 'dev@localhost';
		return who === 'none' ? null : who.toLowerCase();
	}
	try {
		const token = request.headers.get('cf-access-jwt-assertion') ?? cookie(request, 'CF_Authorization');
		if (!token || !env.DSP_ACCESS_AUD) return null;
		const [h, p, s] = token.split('.');
		const header = JSON.parse(new TextDecoder().decode(b64u(h)));
		const payload = JSON.parse(new TextDecoder().decode(b64u(p)));
		if (header.alg !== 'RS256') return null;
		let keys = await accessKeys(env);
		let jwk = keys.find((k) => k.kid === header.kid);
		if (!jwk) { keys = await accessKeys(env, true); jwk = keys.find((k) => k.kid === header.kid); }
		if (!jwk) return null;
		const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
		if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(s), new TextEncoder().encode(`${h}.${p}`)))) return null;
		const now = Math.floor(Date.now() / 1000);
		const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
		if (!auds.includes(env.DSP_ACCESS_AUD) || !payload.exp || payload.exp < now - 30) return null;
		if (payload.type !== undefined && payload.type !== 'app') return null;
		const email = String(payload.email ?? '').trim().toLowerCase();
		return email.includes('@') ? email : null;
	} catch {
		return null;
	}
}

async function sha256hex(s: string) {
	return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const newId = (prefix: string) => prefix + [...crypto.getRandomValues(new Uint8Array(9))].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');

export interface Me {
	id: string;
	name: string | null;
	admin: boolean;
	/** The Remote sign-up, if any: course and whether it was by class code. */
	remote: { experimentId: number | null; viaCode: boolean; approved: boolean } | null;
}

/** The signed-in person, made on first visit. */
export async function whoAmI(env: DspEnv, email: string): Promise<Me> {
	const key = await sha256hex(email);
	let row = await env.DB.prepare('SELECT id, public_name FROM dsp_people WHERE email_key = ?').bind(key).first<{ id: string; public_name: string | null }>();
	if (!row) {
		const id = newId('u');
		await env.DB.prepare('INSERT INTO dsp_people (id, email_key, created_at) VALUES (?, ?, ?) ON CONFLICT (email_key) DO NOTHING').bind(id, key, nowIso()).run();
		row = await env.DB.prepare('SELECT id, public_name FROM dsp_people WHERE email_key = ?').bind(key).first<{ id: string; public_name: string | null }>();
	}
	const app = await env.DB.prepare('SELECT public_name, via_code, experiment_id, status FROM remote_applications WHERE email = ?').bind(email)
		.first<{ public_name: string | null; via_code: string | null; experiment_id: number | null; status: string }>().catch(() => null);
	const admins = (env.ADMIN_EMAILS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
	return {
		id: row!.id,
		name: app?.public_name || row!.public_name || null,
		admin: admins.includes(email),
		remote: app ? { experimentId: app.experiment_id, viaCode: !!app.via_code, approved: app.status === 'approved' } : null,
	};
}

interface ExpRow { slug: string; label: string; remote_experiment_id: number | null; admin_id: string | null }
async function getExp(env: DspEnv, slug: unknown): Promise<ExpRow> {
	const s = cleanSlug(slug);
	const row = await env.DB.prepare('SELECT slug, label, remote_experiment_id, admin_id FROM dsp_experiments WHERE slug = ?').bind(s).first<ExpRow>();
	if (!row) throw new DspError('Unknown experiment.', 404, 'not_found');
	return row;
}

export function roleIn(me: Me, exp: ExpRow): Role {
	if (me.admin) return 'owner';
	const r = me.remote;
	return r && r.approved && r.viaCode && exp.remote_experiment_id !== null && r.experimentId === exp.remote_experiment_id ? 'owner' : 'viewer';
}

/** The person a link names (their public name, any case); without a name, the experiment's admin. */
async function storyOwner(env: DspEnv, exp: ExpRow, name: unknown): Promise<string> {
	const key = nameKey(name);
	if (!key) {
		if (!exp.admin_id) throw new DspError('This experiment has no default story.', 404, 'not_found');
		return exp.admin_id;
	}
	const own = await env.DB.prepare('SELECT id FROM dsp_people WHERE name_key = ?').bind(key).first<{ id: string }>();
	if (own) return own.id;
	// A student's name comes from their Remote sign-up; their DSP id exists once they have opened a DSP page.
	const app = await env.DB.prepare('SELECT email FROM remote_applications WHERE name_key = ?').bind(key).first<{ email: string }>().catch(() => null);
	if (app) {
		const p = await env.DB.prepare('SELECT id FROM dsp_people WHERE email_key = ?').bind(await sha256hex(app.email.toLowerCase())).first<{ id: string }>();
		if (p) return p.id;
	}
	throw new DspError(`Nobody called "${String(name).slice(0, 24)}" has a story here yet.`, 404, 'no_owner');
}

async function names(env: DspEnv, ids: string[]): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	const list = [...new Set(ids)].filter((x) => /^u[a-z0-9]{1,20}$/.test(x)).slice(0, 200);
	if (!list.length) return out;
	const rows = await env.DB.prepare(`SELECT id, email_key, public_name FROM dsp_people WHERE id IN (${list.map(() => '?').join(',')})`).bind(...list)
		.all<{ id: string; email_key: string; public_name: string | null }>();
	// Students: the public name from their Remote sign-up (looked up by key; the table holds addresses, so hash them).
	const apps = await env.DB.prepare("SELECT email, public_name FROM remote_applications WHERE public_name IS NOT NULL").all<{ email: string; public_name: string }>().catch(() => ({ results: [] as { email: string; public_name: string }[] }));
	const byKey = new Map<string, string>();
	for (const a of apps.results) byKey.set(await sha256hex(a.email.toLowerCase()), a.public_name);
	for (const r of rows.results) out[r.id] = byKey.get(r.email_key) || r.public_name || '';
	return out;
}

// ---------- the poll ----------

interface PollRow { id: string; exp: string; owner_id: string; question: string; hypothesis: string; options: string; forum_topic_id: number | null; status: 'open' | 'closed'; closed_at: string | null; kind?: 'pick' | 'rank' }

async function pollView(env: DspEnv, poll: PollRow, me: Me, exp: ExpRow) {
	const votes = await env.DB.prepare('SELECT person_id, choice, role FROM dsp_votes WHERE poll_id = ?').bind(poll.id).all<{ person_id: string; choice: string; role: Role }>();
	const sugg = await env.DB.prepare('SELECT id, author_id, title, body, created_at FROM dsp_suggestions WHERE poll_id = ? ORDER BY created_at').bind(poll.id)
		.all<{ id: string; author_id: string; title: string; body: string | null; created_at: string }>();
	const mine = votes.results.find((v) => v.person_id === me.id) ?? null;
	const canManage = me.admin || me.id === poll.owner_id;
	const showResults = !!mine || poll.status === 'closed' || canManage;
	const who = await names(env, sugg.results.map((s) => s.author_id));
	return {
		id: poll.id,
		kind: poll.kind === 'rank' ? 'rank' : 'pick',
		exp: exp.slug,
		expLabel: exp.label,
		question: poll.question,
		hypothesis: poll.hypothesis,
		status: poll.status,
		closedAt: poll.closed_at,
		forumTopic: poll.forum_topic_id,
		options: parseOptions(poll.options),
		suggestions: sugg.results.map((s) => ({ id: s.id, title: s.title, text: s.body, by: who[s.author_id] || 'Someone', at: s.created_at, mine: s.author_id === me.id })),
		myChoice: mine ? (poll.kind === 'rank' ? splitRanking(mine.choice) : mine.choice) : null,
		myRole: roleIn(me, exp),
		canManage,
		results: showResults ? (poll.kind === 'rank' ? rankTally(votes.results) : tally(votes.results)) : null,
		voters: votes.results.length,
	};
}

async function getPoll(env: DspEnv, id: unknown): Promise<PollRow> {
	const p = await env.DB.prepare('SELECT * FROM dsp_polls WHERE id = ?').bind(String(id ?? '')).first<PollRow>();
	if (!p) throw new DspError('No such vote.', 404, 'not_found');
	return p;
}

// ---------- requests ----------

async function body(request: Request): Promise<Record<string, unknown>> {
	if ((request.headers.get('content-type') ?? '').split(';')[0].trim() !== 'application/json') throw new DspError('Send JSON.', 415);
	const text = await request.text();
	if (text.length > 250_000) throw new DspError('Too large.', 413, 'quota_exceeded');
	try {
		const v = JSON.parse(text);
		if (v && typeof v === 'object' && !Array.isArray(v)) return v;
	} catch {}
	throw new DspError('Invalid JSON.');
}

/** Writes only from this site's own pages. */
function sameSite(request: Request) {
	const origin = request.headers.get('origin');
	if (origin && origin !== new URL(request.url).origin) throw new DspError('Cross-origin request refused.', 403);
	const site = request.headers.get('sec-fetch-site');
	if (site && site !== 'same-origin' && site !== 'none') throw new DspError('Cross-site request refused.', 403);
	if (!origin && !site) throw new DspError('Changes must come from the page.', 403);
}

function needName(me: Me) {
	if (!me.name) throw new DspError('Choose the name others will see first.', 403, 'need_name');
}

async function forumTopic(env: DspEnv, id: number, waitUntil?: (p: Promise<unknown>) => void) {
	const base = forumBase(env);
	const url = `${base}/t/${id}.json?print=true`;
	const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
	const cacheKey = new Request(`https://dsp-forum-cache.amybo.org/t/${id}`);
	if (cache) {
		const hit = await cache.match(cacheKey).catch(() => undefined);
		if (hit) return hit.json();
	}
	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), 6000);
	try {
		const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json', 'user-agent': 'amybo.org DSP (https://amybo.org)' } });
		if (!res.ok) return { error: `The forum answered ${res.status}.` };
		const topic = parseTopic(await res.json(), FORUM);
		if (!topic) return { error: 'The forum thread could not be read.' };
		const out = { topic };
		if (cache) {
			const put = cache.put(cacheKey, new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=120' } }));
			waitUntil ? waitUntil(put) : await put;
		}
		return out;
	} catch {
		return { error: 'The forum could not be reached just now.' };
	} finally {
		clearTimeout(timer);
	}
}

export async function dspApi(ctx: Ctx): Promise<Response> {
	const { env, request } = ctx;
	const url = new URL(request.url);
	const path = url.pathname.replace(/^\/api\/dsp\/?/i, '').replace(/\/$/, '');
	const q = url.searchParams;
	try {
		const email = await signedInEmail(env, request);
		if (!email) throw new DspError('Please sign in.', 401, 'sign_in');
		const me = await whoAmI(env, email);
		const m = request.method;
		if (m !== 'GET' && m !== 'HEAD') sameSite(request);

		// The experiments' data files, from R2 (later: built from the live points in D1, in the same shape).
		if (m === 'GET' && path.startsWith('data/')) {
			const file = path.slice(5);
			if (!/^(index\.json|exp\/[a-z0-9-]{1,64}\.json)$/.test(file)) throw new DspError('Not found.', 404, 'not_found');
			if (!env.DSP_DATA) throw new DspError('The data store is not set up (DSP_DATA).', 503, 'unavailable');
			const obj = await env.DSP_DATA.get(`dsp/data/${file}`);
			if (!obj) throw new DspError('Not found.', 404, 'not_found');
			return new Response(obj.body as unknown as ReadableStream, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, max-age=300', etag: obj.httpEtag } });
		}

		// Pictures, clips and model pages for write-ups, from the same private bucket (dsp/media/).
		if (m === 'GET' && path.startsWith('media/')) {
			const file = path.slice(6);
			const type = MEDIA[(/\.([a-z0-9]+)$/.exec(file) ?? [])[1] ?? ''];
			if (!type || !/^[a-z0-9][a-z0-9._-]{0,120}$/.test(file)) throw new DspError('Not found.', 404, 'not_found');
			if (!env.DSP_DATA) throw new DspError('The data store is not set up (DSP_DATA).', 503, 'unavailable');
			const key = `dsp/media/${file}`;
			const headers: Record<string, string> = { 'content-type': type, 'cache-control': 'private, max-age=3600', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' };
			// Video players (Safari on a phone in particular) ask for byte ranges.
			const want = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
			if (want && (want[1] || want[2])) {
				const head = await env.DSP_DATA.head(key);
				if (!head) throw new DspError('Not found.', 404, 'not_found');
				const size = head.size;
				let start = want[1] ? Number(want[1]) : Math.max(0, size - Number(want[2]));
				let end = want[1] && want[2] ? Math.min(Number(want[2]), size - 1) : size - 1;
				if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
				const part = await env.DSP_DATA.get(key, { range: { offset: start, length: end - start + 1 } });
				if (!part) throw new DspError('Not found.', 404, 'not_found');
				return new Response(part.body as unknown as ReadableStream, { status: 206, headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
			}
			const obj = await env.DSP_DATA.get(key);
			if (!obj) throw new DspError('Not found.', 404, 'not_found');
			return new Response(obj.body as unknown as ReadableStream, { headers: { ...headers, etag: obj.httpEtag } });
		}

		if (m === 'GET' && path === 'me') {
			let role: Role | null = null, ownerId: string | null = null, ownerErr: string | null = null, label: string | null = null;
			if (q.get('exp')) {
				const exp = await getExp(env, q.get('exp'));
				role = roleIn(me, exp); label = exp.label;
				try { ownerId = await storyOwner(env, exp, q.get('owner')); } catch (e) { ownerErr = e instanceof DspError ? e.message : 'Not found.'; }
			}
			return json({ id: me.id, name: me.name, admin: me.admin, student: !!me.remote?.viaCode, role, exp: label, ownerId, ownerError: ownerErr, nameFromRemote: !!(me.remote && me.name) });
		}

		if (m === 'POST' && path === 'name') {
			if (me.remote && me.name) throw new DspError('Your name comes from your Remote sign-up; ask the course organiser to change it.', 409);
			const { name, key } = checkName((await body(request)).name);
			const clash = await env.DB.prepare('SELECT 1 FROM remote_applications WHERE name_key = ?').bind(key).first().catch(() => null);
			if (clash) throw new DspError('That name is taken; choose another.', 409, 'name_taken');
			try {
				await env.DB.prepare('UPDATE dsp_people SET public_name = ?, name_key = ? WHERE id = ?').bind(name, key, me.id).run();
			} catch {
				throw new DspError('That name is taken; choose another.', 409, 'name_taken');
			}
			return json({ ok: true, name });
		}

		if (m === 'GET' && path.startsWith('docs/')) {
			const coll = path.slice(5) as Coll;
			if (!COLLS.includes(coll)) throw new DspError('Not found.', 404, 'not_found');
			const rows = await env.DB.prepare('SELECT author, data FROM dsp_docs WHERE coll = ?').bind(coll).all<{ author: string; data: string }>();
			return json({ docs: rows.results.map((r) => ({ id: r.author, data: JSON.parse(r.data) })) });
		}
		if (m === 'PUT' && path.startsWith('docs/')) {
			const [coll, author] = path.slice(5).split('/') as [Coll, string];
			if (!COLLS.includes(coll) || !author) throw new DspError('Not found.', 404, 'not_found');
			if (author !== me.id && !me.admin) throw new DspError('You can change only your own views, notes and stories.', 403, 'invalid_argument');
			needName(me);
			const data = checkDoc(await body(request));
			await env.DB.prepare('INSERT INTO dsp_docs (coll, author, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (coll, author) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
				.bind(coll, author, data, nowIso()).run();
			return json({ ok: true });
		}

		if (m === 'GET' && path === 'profiles') {
			const ids = (q.get('ids') ?? '').split(',').filter(Boolean);
			const n = await names(env, ids);
			return json(Object.fromEntries(Object.entries(n).map(([k, v]) => [k, { name: v }])));
		}

		if (m === 'GET' && path === 'poll') {
			const exp = await getExp(env, q.get('exp'));
			const owner = await storyOwner(env, exp, q.get('owner'));
			const kind = q.get('kind') === 'rank' ? 'rank' : 'pick';
			const poll = await env.DB.prepare('SELECT * FROM dsp_polls WHERE exp = ? AND owner_id = ? AND kind = ?').bind(exp.slug, owner, kind).first<PollRow>();
			return json({ poll: poll ? await pollView(env, poll, me, exp) : null });
		}

		if (m === 'POST' && path === 'vote') {
			const b = await body(request);
			const poll = await getPoll(env, b.poll);
			const exp = await getExp(env, poll.exp);
			if (poll.status !== 'open') throw new DspError('This vote is closed.', 409, 'closed');
			needName(me);
			let choice: string;
			const suggest = async (other: { title?: unknown; text?: unknown }) => {
				const s = checkSuggestion(other);
				const same = await env.DB.prepare('SELECT id FROM dsp_suggestions WHERE poll_id = ? AND title_key = ?').bind(poll.id, s.key).first<{ id: string }>();
				if (same) return `s:${same.id}`;
				const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM dsp_suggestions WHERE poll_id = ? AND author_id = ?').bind(poll.id, me.id).first<number>('n');
				if ((count ?? 0) >= 3) throw new DspError('You have made three suggestions already; vote for one of them.', 429);
				const id = newId('s');
				await env.DB.prepare('INSERT INTO dsp_suggestions (id, poll_id, author_id, title, title_key, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
					.bind(id, poll.id, me.id, s.title, s.key, s.body, nowIso()).run();
				return `s:${id}`;
			};
			if (poll.kind === 'rank') {
				// A ranking: b.ranking is the voter's order, best first. An Other ({title, text}) is added to the list and
				// put at b.otherAt (default: the end).
				const list = Array.isArray(b.ranking) ? b.ranking.map(String) : [];
				if (b.other && typeof b.other === 'object') {
					const s = await suggest(b.other as { title?: unknown; text?: unknown });
					if (!list.includes(s)) list.splice(Math.max(0, Math.min(list.length, Number(b.otherAt ?? list.length) | 0)), 0, s);
				}
				const keys = new Set(parseOptions(poll.options).map((o) => `o:${o.key}`));
				const sids = (await env.DB.prepare('SELECT id FROM dsp_suggestions WHERE poll_id = ?').bind(poll.id).all<{ id: string }>()).results;
				for (const s of sids) keys.add(`s:${s.id}`);
				choice = checkRanking(list, (c) => keys.has(c)).join(',');
			} else if (b.other && typeof b.other === 'object') {
				choice = await suggest(b.other as { title?: unknown; text?: unknown });
			} else {
				choice = String(b.choice ?? '');
				const ok = choice.startsWith('o:')
					? parseOptions(poll.options).some((o) => `o:${o.key}` === choice)
					: choice.startsWith('s:') && !!(await env.DB.prepare('SELECT 1 FROM dsp_suggestions WHERE poll_id = ? AND id = ?').bind(poll.id, choice.slice(2)).first());
				if (!ok) throw new DspError('Choose one of the answers.');
			}
			await env.DB.prepare('INSERT INTO dsp_votes (poll_id, person_id, choice, role, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (poll_id, person_id) DO UPDATE SET choice = excluded.choice, role = excluded.role, updated_at = excluded.updated_at')
				.bind(poll.id, me.id, choice, roleIn(me, exp), nowIso()).run();
			return json({ poll: await pollView(env, (await getPoll(env, poll.id)), me, exp) });
		}

		if (m === 'POST' && path === 'poll') {
			const b = await body(request);
			const poll = await getPoll(env, b.poll);
			if (!(me.admin || me.id === poll.owner_id)) throw new DspError('Only the experiment admin can change this vote.', 403);
			if (b.status === 'open' || b.status === 'closed') {
				await env.DB.prepare('UPDATE dsp_polls SET status = ?, closed_at = ? WHERE id = ?').bind(b.status, b.status === 'closed' ? nowIso() : null, poll.id).run();
			}
			if ('forumTopic' in b) await env.DB.prepare('UPDATE dsp_polls SET forum_topic_id = ? WHERE id = ?').bind(topicId(b.forumTopic), poll.id).run();
			if (typeof b.removeSuggestion === 'string') {
				const item = `s:${b.removeSuggestion}`;
				if (poll.kind === 'rank') {
					// Take the suggestion out of every order that has it; an order left empty is deleted.
					const rows = (await env.DB.prepare('SELECT person_id, choice FROM dsp_votes WHERE poll_id = ?').bind(poll.id).all<{ person_id: string; choice: string }>()).results;
					const ops = rows.filter((r) => splitRanking(r.choice).includes(item)).map((r) => {
						const rest = splitRanking(r.choice).filter((c) => c !== item);
						return rest.length
							? env.DB.prepare('UPDATE dsp_votes SET choice = ? WHERE poll_id = ? AND person_id = ?').bind(rest.join(','), poll.id, r.person_id)
							: env.DB.prepare('DELETE FROM dsp_votes WHERE poll_id = ? AND person_id = ?').bind(poll.id, r.person_id);
					});
					await env.DB.batch([...ops, env.DB.prepare('DELETE FROM dsp_suggestions WHERE poll_id = ? AND id = ?').bind(poll.id, b.removeSuggestion)]);
				} else {
					await env.DB.batch([
						env.DB.prepare('DELETE FROM dsp_votes WHERE poll_id = ? AND choice = ?').bind(poll.id, item),
						env.DB.prepare('DELETE FROM dsp_suggestions WHERE poll_id = ? AND id = ?').bind(poll.id, b.removeSuggestion),
					]);
				}
			}
			return json({ poll: await pollView(env, await getPoll(env, poll.id), me, await getExp(env, poll.exp)) });
		}

		if (m === 'GET' && path === 'forum') {
			const poll = await getPoll(env, q.get('poll'));
			if (!poll.forum_topic_id) return json({ topic: null });
			return json(await forumTopic(env, poll.forum_topic_id, ctx.waitUntil?.bind(ctx)));
		}

		throw new DspError('Not found.', 404, 'not_found');
	} catch (e) {
		if (e instanceof DspError) return json({ ok: false, error: e.message, code: e.code }, e.status);
		console.error('dsp', e);
		return json({ ok: false, error: 'Something went wrong. Please try again.', code: 'server' }, 500);
	}
}

/**
 * amybo.org/DSP/<EXPERIMENT>/<Name>[/<detail>] (any case): that person's write-up of the experiment (public/dsp/writeup.html),
 * or one of its detail pages. /DSP and /DSP/<EXPERIMENT> give the experiment admin's write-up. /dsp/ itself is the chart
 * explorer with every series, log and the automatic write-up ("Show all data").
 */
export async function dspPage(ctx: Ctx & { env: DspEnv & { ASSETS: { fetch: (r: Request | string) => Promise<Response> } } }): Promise<Response | null> {
	const url = new URL(ctx.request.url);
	// Files beside the pages (/dsp/amybo.js, /dsp/img/…) and the explorer itself (/dsp/) are served as they are.
	const m = /^\/dsp(?:\/([a-z0-9-]+))?(?:\/([^/.]+))?(?:\/([a-z0-9-]+))?\/?$/i.exec(url.pathname);
	if (!m || ctx.request.method !== 'GET' || url.pathname === '/dsp/') return null;
	const [, expRaw, ownerRaw, detailRaw] = m;
	if (expRaw && ['img', 'data', 'writeup', 'amybo'].includes(expRaw.toLowerCase())) return null;
	if (!(await signedInEmail(ctx.env, ctx.request))) return new Response('Please sign in (Cloudflare Access).', { status: 401 });
	let owner: string | null = null;
	try { owner = ownerRaw ? decodeURIComponent(ownerRaw) : null; } catch { return new Response('Not found', { status: 404 }); }
	const route = { exp: (expRaw ?? 'glas26dec').toLowerCase(), owner, detail: detailRaw ? detailRaw.toLowerCase() : null };
	if (owner && !/^[\p{L}\p{N} _-]{1,24}$/u.test(owner)) return new Response('Not found', { status: 404 });
	const page = await ctx.env.ASSETS.fetch(new Request(new URL('/dsp/writeup.html', url)));
	const html = (await page.text()).replace('<!--DSP_ROUTE-->', `<script>window.DSP_ROUTE=${JSON.stringify(route).replace(/</g, '\\u003c')}</script>`);
	return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}
