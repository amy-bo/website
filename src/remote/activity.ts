// Remote access: who signed in to each Pi and what they changed there, for the admins only (/admin/remote/activity/).
//
// Two sources:
// - Each Pi's audit proxy (Remote/pi/ in Martin's AMYBO repo) sits in front of the guarded Pioreactor UI. For every
//   state-changing request it reads the signed-in Cloudflare Access email (checking the Access JWT against the team's
//   keys), writes "<email> (remote): <what>" into the Pioreactor's own experiment log, and POSTs the same record here
//   (POST /api/remote/actions, a bearer token whose SHA-256 is REMOTE_AUDIT_TOKEN_SHA256; only the hash is public).
// - Cloudflare Access's own authentication log (sign-in times, IP address, country) and its user list, read with the
//   same API token as the policy sync. The logs need the token permission "Access: Audit Logs Read".
//
// Privacy: shown only on the admin page (behind the admin Access application and ADMIN_EMAILS). The cron Worker deletes
// the action records 30 days after the experiment's last day (server.ts purge); Cloudflare keeps its own log under its
// retention policy.
import { cleanLine, EMAIL_RE, escapeHtml as esc, nowIso } from '../../eventsandeye/src/util';
import { accessApiReady, AccessSyncError, cf } from './access';
import { adminEmails, type ApplicationRow, type ExperimentRow, RemoteError } from './core';
import { type Ctx, type Env as ServerEnv, handle } from './server';

export interface Env extends ServerEnv {
	/** SHA-256 (hex) of the Pis' audit token. The token itself is only on the Pis. */
	REMOTE_AUDIT_TOKEN_SHA256?: string;
}

/** Days after an experiment's last day that its action records are kept. */
export const KEEP_ACTIONS_DAYS = 30;
/** Action records for no known experiment (a renamed or deleted one) go after this. */
export const KEEP_ORPHAN_ACTIONS_DAYS = 180;
export const MAX_ACTIONS_PER_REQUEST = 50;

export interface ActionRow {
	id: number;
	hostname: string;
	email: string;
	at: string;
	method: string;
	path: string;
	summary: string;
	unit: string | null;
	experiment: string | null;
	status: number | null;
	verified: number;
	received_at: string;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Constant-time comparison of two equal-length hex strings. */
function sameHex(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

/** Whether the request carries the Pis' audit token. */
export async function auditTokenOk(env: Env, request: Request): Promise<boolean> {
	const want = (env.REMOTE_AUDIT_TOKEN_SHA256 ?? '').trim().toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(want)) return false;
	const m = /^Bearer\s+(\S{32,200})$/i.exec(request.headers.get('authorization') ?? '');
	if (!m) return false;
	const got = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m[1])));
	return sameHex(got, want);
}

const METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Checks and tidies one record from a Pi. Throws RemoteError naming the field. */
export function checkAction(v: unknown, hosts: Set<string>, now = new Date()): Omit<ActionRow, 'id' | 'received_at'> {
	if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RemoteError('Each action is an object.');
	const a = v as Record<string, unknown>;
	const hostname = String(a.hostname ?? '').trim().toLowerCase();
	if (!hosts.has(hostname)) throw new RemoteError('Unknown hostname.', 400, 'hostname');
	const email = String(a.email ?? '').trim().toLowerCase().slice(0, 254);
	if (!EMAIL_RE.test(email)) throw new RemoteError('Invalid email.', 400, 'email');
	const t = Date.parse(String(a.at ?? ''));
	// From a Pi's clock: at most a day ahead (a wrong clock), and not older than the longest we keep anything.
	if (Number.isNaN(t) || t > now.getTime() + 864e5 || t < now.getTime() - KEEP_ORPHAN_ACTIONS_DAYS * 864e5) throw new RemoteError('Invalid time.', 400, 'at');
	const method = String(a.method ?? '').toUpperCase();
	if (!METHODS.has(method)) throw new RemoteError('Invalid method.', 400, 'method');
	const path = cleanLine(a.path, 500);
	if (!path || !path.startsWith('/')) throw new RemoteError('Invalid path.', 400, 'path');
	const summary = cleanLine(a.summary, 300) ?? `${method} ${path}`;
	const status = a.status === null || a.status === undefined || a.status === '' ? null : Number(a.status);
	if (status !== null && !(Number.isInteger(status) && status >= 100 && status <= 599)) throw new RemoteError('Invalid status.', 400, 'status');
	return {
		hostname, email, at: new Date(t).toISOString(), method, path, summary,
		unit: cleanLine(a.unit, 64), experiment: cleanLine(a.experiment, 200), status, verified: a.verified === true ? 1 : 0,
	};
}

/**
 * POST /api/remote/actions, from the Pis' audit proxies: one record, or {actions: [...]} (up to 50), or {actions: [],
 * hostname} as a ping. Answers {ok, stored, ends_on, keep_days}: the experiment's last day, so the Pi can delete its own
 * attribution log entries keep_days after it.
 */
export const postActions = handle(async (ctx: Ctx) => {
	const env = ctx.env as Env;
	const { request } = ctx;
	if (!(env.REMOTE_AUDIT_TOKEN_SHA256 ?? '').trim()) throw new RemoteError('Action records are not set up (REMOTE_AUDIT_TOKEN_SHA256).', 503);
	if (!(await auditTokenOk(env, request))) throw new RemoteError('Not authorised.', 401);
	if (!(request.headers.get('content-type') || '').includes('application/json')) throw new RemoteError('Expected JSON.', 415);
	const text = await request.text();
	if (text.length > 100_000) throw new RemoteError('Request too large.', 413);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new RemoteError('Invalid JSON.');
	}
	const wrapped = !!body && typeof body === 'object' && Array.isArray((body as { actions?: unknown }).actions);
	const list = wrapped ? (body as { actions: unknown[] }).actions : [body];
	if (list.length > MAX_ACTIONS_PER_REQUEST) throw new RemoteError(`Send at most ${MAX_ACTIONS_PER_REQUEST} actions at a time.`, 413);
	const expRows = (await env.DB.prepare('SELECT hostname, ends_on FROM remote_experiments').all<{ hostname: string; ends_on: string | null }>()).results;
	const hosts = new Set(expRows.map((r) => r.hostname.toLowerCase()));
	const rows = list.map((x) => checkAction(x, hosts));
	// The Pi deletes its own attribution log entries 30 days after the last day, so every answer says what that day is.
	// An empty {actions: [], hostname} is a ping for just that.
	const host = (rows[0]?.hostname ?? String((body as { hostname?: unknown })?.hostname ?? '')).trim().toLowerCase();
	if (!rows.length && !hosts.has(host)) throw new RemoteError('Unknown hostname.', 400, 'hostname');
	const ends_on = expRows.find((r) => r.hostname.toLowerCase() === host)?.ends_on ?? null;
	const now = nowIso();
	if (rows.length) await env.DB.batch(rows.map((r) => env.DB.prepare('INSERT INTO remote_actions (hostname, email, at, method, path, summary, unit, experiment, status, verified, received_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
		.bind(r.hostname, r.email, r.at, r.method, r.path, r.summary, r.unit, r.experiment, r.status, r.verified, now)));
	return { ok: true, stored: rows.length, ends_on, keep_days: KEEP_ACTIONS_DAYS };
});

/** The name the bioreactor's log shows for the organisers, who have no application of their own. */
export const ADMIN_PUBLIC_NAME = 'AMYBO admin';

/**
 * GET /api/remote/names?hostname=…, from a Pi's audit proxy (the same bearer token as the action records): the public
 * user name of everyone let in to that Pi, keyed by the SHA-256 of their email address, so the Pi can write names
 * instead of addresses in the bioreactor's log without holding a list of addresses. Also the experiment's last day.
 */
export const getNames = handle(async (ctx: Ctx) => {
	const env = ctx.env as Env;
	if (!(env.REMOTE_AUDIT_TOKEN_SHA256 ?? '').trim()) throw new RemoteError('Action records are not set up (REMOTE_AUDIT_TOKEN_SHA256).', 503);
	if (!(await auditTokenOk(env, ctx.request))) throw new RemoteError('Not authorised.', 401);
	const hostname = (new URL(ctx.request.url).searchParams.get('hostname') ?? '').trim().toLowerCase();
	const exp = await env.DB.prepare('SELECT * FROM remote_experiments WHERE lower(hostname) = ?').bind(hostname).first<ExperimentRow>();
	if (!exp) throw new RemoteError('Unknown hostname.', 400, 'hostname');
	const rows = (await env.DB.prepare(`SELECT email, public_name FROM remote_applications WHERE experiment_id = ? AND status = 'approved' AND public_name IS NOT NULL`).bind(exp.id).all<{ email: string; public_name: string }>()).results;
	const sha = async (email: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase())));
	const names: Record<string, string> = {};
	for (const e of adminEmails(env)) names[await sha(e)] = ADMIN_PUBLIC_NAME;
	for (const r of rows) names[await sha(r.email)] = r.public_name;
	return { ok: true, hostname: exp.hostname.toLowerCase(), names, ends_on: exp.ends_on, keep_days: KEEP_ACTIONS_DAYS };
});

// ---------- time spent ----------

/** Minutes without a beat that end a session. */
export const SESSION_GAP_MINUTES = 10;
export const MAX_BEATS_PER_REQUEST = 500;

export interface PresenceRow { hostname: string; user_key: string; minute: string; changes: number }
export interface Session { start: string; end: string; minutes: number; changes: number }

/**
 * POST /api/remote/presence, from the Pis' audit proxies: {hostname, beats: [{user, at, changes}]}. One beat is one
 * minute in which a signed-in person's browser made a request to the Pi or held a connection open; `user` is the
 * SHA-256 of their email address (the Pi sends no address here), `changes` how many changes they made in that minute.
 * Sent again, a minute keeps its highest count.
 */
export const postPresence = handle(async (ctx: Ctx) => {
	const env = ctx.env as Env;
	const { request } = ctx;
	if (!(env.REMOTE_AUDIT_TOKEN_SHA256 ?? '').trim()) throw new RemoteError('Action records are not set up (REMOTE_AUDIT_TOKEN_SHA256).', 503);
	if (!(await auditTokenOk(env, request))) throw new RemoteError('Not authorised.', 401);
	if (!(request.headers.get('content-type') || '').includes('application/json')) throw new RemoteError('Expected JSON.', 415);
	const text = await request.text();
	if (text.length > 100_000) throw new RemoteError('Request too large.', 413);
	let body: { hostname?: unknown; beats?: unknown };
	try {
		body = JSON.parse(text);
	} catch {
		throw new RemoteError('Invalid JSON.');
	}
	const hostname = String(body?.hostname ?? '').trim().toLowerCase();
	const exp = await env.DB.prepare('SELECT hostname, ends_on FROM remote_experiments WHERE lower(hostname) = ?').bind(hostname).first<{ hostname: string; ends_on: string | null }>();
	if (!exp) throw new RemoteError('Unknown hostname.', 400, 'hostname');
	const list = Array.isArray(body.beats) ? body.beats : [];
	if (list.length > MAX_BEATS_PER_REQUEST) throw new RemoteError(`Send at most ${MAX_BEATS_PER_REQUEST} beats at a time.`, 413);
	const now = Date.now();
	const rows = list.map((v) => {
		const b = (v ?? {}) as Record<string, unknown>;
		const user = String(b.user ?? '').toLowerCase();
		if (!/^[0-9a-f]{64}$/.test(user)) throw new RemoteError('Invalid user.', 400, 'user');
		const t = Date.parse(String(b.at ?? ''));
		if (Number.isNaN(t) || t > now + 864e5 || t < now - KEEP_ORPHAN_ACTIONS_DAYS * 864e5) throw new RemoteError('Invalid time.', 400, 'at');
		const changes = Number(b.changes ?? 0);
		if (!Number.isInteger(changes) || changes < 0 || changes > 100_000) throw new RemoteError('Invalid changes.', 400, 'changes');
		return { user, minute: `${new Date(t).toISOString().slice(0, 16)}:00Z`, changes };
	});
	if (rows.length) await env.DB.batch(rows.map((r) => env.DB.prepare('INSERT INTO remote_presence (hostname, user_key, minute, changes) VALUES (?,?,?,?) ON CONFLICT (hostname, user_key, minute) DO UPDATE SET changes = max(changes, excluded.changes)').bind(hostname, r.user, r.minute, r.changes)));
	return { ok: true, stored: rows.length, ends_on: exp.ends_on, keep_days: KEEP_ACTIONS_DAYS };
});

/** Groups one person's minutes into sessions: a new one after more than `gap` minutes without a beat. */
export function sessionsOf(rows: Pick<PresenceRow, 'minute' | 'changes'>[], gap = SESSION_GAP_MINUTES): Session[] {
	const sorted = [...rows].sort((a, b) => a.minute.localeCompare(b.minute));
	const out: Session[] = [];
	let cur: { first: number; last: number; changes: number } | null = null;
	const close = () => { if (cur) out.push({ start: new Date(cur.first).toISOString(), end: new Date(cur.last + 60_000).toISOString(), minutes: Math.round((cur.last - cur.first) / 60_000) + 1, changes: cur.changes }); };
	for (const r of sorted) {
		const t = Date.parse(r.minute);
		if (Number.isNaN(t)) continue;
		if (cur && t - cur.last <= gap * 60_000) { cur.last = Math.max(cur.last, t); cur.changes += r.changes; continue; }
		close();
		cur = { first: t, last: t, changes: r.changes };
	}
	close();
	return out;
}

export const duration = (minutes: number) => (minutes >= 60 ? `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min` : `${minutes} min`);

export interface TimeRow {
	userKey: string;
	email: string;
	name: string;
	supervisorConsentAt: string | null;
	sessions: Session[];
	totalMinutes: number;
	signIns: SignIn[];
}

const shaHex = async (s: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s.trim().toLowerCase())));

/**
 * Time spent per person for one experiment: the Pi's minutes grouped into sessions, joined to the people by the hash of
 * their email address, with Cloudflare's sign-in times beside them. People who signed up but never connected are listed
 * with no sessions; minutes for someone no longer signed up are listed without a name.
 */
export async function timeSpent(env: Env, exp: ExperimentRow, apps: ApplicationRow[], presence: PresenceRow[], signIns: SignIn[]): Promise<TimeRow[]> {
	const mine = presence.filter((p) => p.hostname === exp.hostname.toLowerCase());
	const byKey = new Map<string, PresenceRow[]>();
	for (const p of mine) byKey.set(p.user_key, [...(byKey.get(p.user_key) ?? []), p]);
	const people: { email: string; name: string; consent: string | null }[] = [
		...apps.filter((a) => a.experiment_id === exp.id && a.status === 'approved').map((a) => ({ email: a.email.toLowerCase(), name: a.public_name ?? a.name, consent: a.supervisor_consent_at })),
		...adminEmails(env).filter((e) => !apps.some((a) => a.email.toLowerCase() === e)).map((e) => ({ email: e, name: ADMIN_PUBLIC_NAME, consent: null })),
	];
	const out: TimeRow[] = [];
	const seen = new Set<string>();
	for (const p of people) {
		const key = await shaHex(p.email);
		seen.add(key);
		const sessions = sessionsOf(byKey.get(key) ?? []);
		out.push({ userKey: key, email: p.email, name: p.name, supervisorConsentAt: p.consent, sessions, totalMinutes: sessions.reduce((n, s) => n + s.minutes, 0), signIns: signIns.filter((s) => s.email === p.email && forExperiment(s, exp) && s.allowed).sort((a, b) => a.at.localeCompare(b.at)) });
	}
	for (const [key, rows] of byKey) {
		if (seen.has(key)) continue;
		const sessions = sessionsOf(rows);
		out.push({ userKey: key, email: '', name: '', supervisorConsentAt: null, sessions, totalMinutes: sessions.reduce((n, s) => n + s.minutes, 0), signIns: [] });
	}
	return out.sort((a, b) => (a.name || '~').localeCompare(b.name || '~') || a.userKey.localeCompare(b.userKey));
}

/** One CSV cell: quoted when needed, and never starting a formula in a spreadsheet. */
const cell = (v: unknown) => {
	let s = String(v ?? '');
	if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * The time record as CSV, for the organiser. `supervisor`: only the people who agreed to their record going to their
 * course supervisor, with when they agreed, and without IP addresses or countries (not part of what they agreed to).
 */
export function timeCsv(exp: Pick<ExperimentRow, 'name' | 'hostname'>, rows: TimeRow[], supervisor: boolean): string {
	const utc = (iso: string) => iso.slice(0, 16).replace('T', ' ');
	const head = ['public_name', 'email', 'record', 'start_utc', 'end_utc', 'minutes', 'changes', ...(supervisor ? ['agreed_to_share_utc'] : ['ip', 'country', 'shares_with_supervisor'])];
	const lines = [head.join(',')];
	for (const r of rows) {
		if (supervisor && !r.supervisorConsentAt) continue;
		const who = [r.name || '(no longer signed up)', r.email];
		const tail = (ip = '', country = '') => (supervisor ? [utc(r.supervisorConsentAt ?? '')] : [ip, country, r.supervisorConsentAt ? 'yes' : 'no']);
		lines.push([...who, 'total', '', '', r.totalMinutes, r.sessions.reduce((n, s) => n + s.changes, 0), ...tail()].map(cell).join(','));
		for (const s of r.sessions) lines.push([...who, 'session', utc(s.start), utc(s.end), s.minutes, s.changes, ...tail()].map(cell).join(','));
		for (const s of r.signIns) lines.push([...who, 'sign_in', utc(s.at), '', '', '', ...tail(s.ip, s.country)].map(cell).join(','));
	}
	return `${lines.join('\r\n')}\r\n`;
}

async function loadPresence(env: Env): Promise<PresenceRow[]> {
	const has = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_presence'`).first();
	return has ? (await env.DB.prepare('SELECT * FROM remote_presence ORDER BY minute LIMIT 500000').all<PresenceRow>()).results : [];
}

/** GET /admin/remote/activity/?csv=time|supervisor&experiment=<id> (behind the admin middleware). */
export async function activityCsv(env: Env, kind: string, experimentId: number): Promise<Response> {
	const exp = await env.DB.prepare('SELECT * FROM remote_experiments WHERE id = ?').bind(experimentId).first<ExperimentRow>();
	if (!exp || (kind !== 'time' && kind !== 'supervisor')) return new Response('No such export.', { status: 404 });
	const apps = (await env.DB.prepare('SELECT * FROM remote_applications').all<ApplicationRow>()).results;
	const cfData = await cloudflareActivity(env);
	const rows = await timeSpent(env, exp, apps, await loadPresence(env), cfData.signIns);
	const file = `remote-${kind === 'supervisor' ? 'for-supervisor' : 'time'}-${exp.hostname.replace(/[^a-z0-9.-]/gi, '')}-${nowIso().slice(0, 10)}.csv`;
	return new Response(timeCsv(exp, rows, kind === 'supervisor'), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${file}"`, 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

// ---------- the admin page ----------

export interface SignIn {
	email: string;
	at: string;
	ip: string;
	country: string;
	allowed: boolean;
	appUid: string;
	appDomain: string;
}

interface LogEntry { user_email?: string; ip_address?: string; app_uid?: string; app_domain?: string; allowed?: boolean; created_at?: string; country?: string }
interface AccessUser { email?: string; name?: string; last_successful_login?: string | null }

/** Cloudflare Access's authentication log (newest first) and user list. Errors come back as messages, never thrown. */
export async function cloudflareActivity(env: Env): Promise<{ signIns: SignIn[]; users: AccessUser[]; errors: string[] }> {
	const errors: string[] = [];
	if (!accessApiReady(env)) return { signIns: [], users: [], errors: ['Sign-ins from Cloudflare are not shown: CF_ACCESS_API_TOKEN and CF_ACCOUNT_ID are not set on the amybo Pages project.'] };
	const why = (e: unknown) => (e instanceof AccessSyncError ? e.message.replace(/ Check that CF_ACCESS_API_TOKEN.*$/, '') : 'Could not reach the Cloudflare API.');
	let signIns: SignIn[] = [];
	let users: AccessUser[] = [];
	try {
		const since = new Date(Date.now() - 180 * 864e5).toISOString();
		const log = await cf<LogEntry[]>(env, 'GET', `/access/logs/access_requests?limit=1000&direction=desc&since=${encodeURIComponent(since)}`);
		signIns = (Array.isArray(log) ? log : []).filter((l) => l.user_email && l.created_at).map((l) => ({
			email: l.user_email!.toLowerCase(), at: l.created_at!, ip: l.ip_address ?? '', country: (l.country ?? '').toUpperCase(), allowed: l.allowed !== false, appUid: l.app_uid ?? '', appDomain: (l.app_domain ?? '').toLowerCase(),
		}));
	} catch (e) {
		errors.push(`Cloudflare sign-in log not available: ${why(e)} The API token needs "Access: Audit Logs Read" (account permission) to read it.`);
	}
	try {
		const u = await cf<AccessUser[]>(env, 'GET', '/access/users?per_page=1000');
		users = Array.isArray(u) ? u : [];
	} catch (e) {
		errors.push(`Cloudflare user list not available: ${why(e)} The API token needs "Access: Users Read" or Edit.`);
	}
	return { signIns, users, errors };
}

/** Whether a log entry is a sign-in to this experiment's Pi (its Access application, or its host name). */
export const forExperiment = (s: SignIn, exp: Pick<ExperimentRow, 'hostname' | 'access_app_id'>) =>
	(!!exp.access_app_id && s.appUid === exp.access_app_id) || s.appDomain.split('/')[0] === exp.hostname.toLowerCase();

const when = (iso: string | null | undefined) => (iso ? esc(iso.slice(0, 16).replace('T', ' ')) : '');

export interface PersonRow {
	email: string;
	name: string;
	signIns: SignIn[];
	lastLogin: string | null;
	lastAction: ActionRow | null;
	actions: number;
}

/** One row per person seen for an experiment: assigned, signed in, or recorded changing something. */
export function people(exp: ExperimentRow, apps: ApplicationRow[], actions: ActionRow[], signIns: SignIn[], users: AccessUser[], admins = new Set<string>()): PersonRow[] {
	const mine = signIns.filter((s) => forExperiment(s, exp));
	const acts = actions.filter((a) => a.hostname === exp.hostname.toLowerCase());
	const emails = new Set<string>([
		...apps.filter((a) => a.experiment_id === exp.id && a.status === 'approved').map((a) => a.email.toLowerCase()),
		...mine.map((s) => s.email),
		...acts.map((a) => a.email),
	]);
	const byEmail = new Map(apps.map((a) => [a.email.toLowerCase(), a]));
	const userBy = new Map(users.filter((u) => u.email).map((u) => [u.email!.toLowerCase(), u]));
	return [...emails].sort().map((email) => {
		const mineActs = acts.filter((a) => a.email === email).sort((a, b) => b.at.localeCompare(a.at));
		const u = userBy.get(email);
		return {
			email,
			name: byEmail.get(email)?.public_name ?? byEmail.get(email)?.name ?? (admins.has(email) ? ADMIN_PUBLIC_NAME : ''),
			signIns: mine.filter((s) => s.email === email).sort((a, b) => b.at.localeCompare(a.at)),
			lastLogin: u?.last_successful_login ?? null,
			lastAction: mineActs[0] ?? null,
			actions: mineActs.length,
		};
	});
}

export const STYLE = `body{font:15px/1.45 system-ui,sans-serif;max-width:72rem;margin:2rem auto;padding:0 1rem;color:#14210f}.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:.5rem 0 1.5rem}table{border-collapse:collapse;width:100%;min-width:40rem}th,td{padding:.45rem .5rem;border-bottom:1px solid #dde5d8;text-align:left;vertical-align:top}th{font-size:.8rem;color:#4b5d44}a{color:#175a00}.exp{padding:1rem;border:1px solid #dde5d8;border-radius:12px;margin:1rem 0}.exp h3{margin-top:0}.exp h3 small{font-weight:normal;color:#4b5d44}.bad{color:#b3261e;font-weight:600}.help{color:#4b5d44;font-size:.9rem}small{color:#4b5d44}code{font-size:.85em;word-break:break-all}@media (max-width:40rem){body{margin:1rem auto}table.cards{min-width:0}table.cards thead{display:none}table.cards tr{display:block;border-bottom:1px solid #dde5d8;padding:.4rem 0}table.cards td{display:grid;grid-template-columns:7rem 1fr;gap:.5rem;border:0;padding:.2rem 0}table.cards td::before{content:attr(data-l);font-size:.8rem;color:#4b5d44;font-weight:600}}`;

/** GET /admin/remote/activity/ (behind the admin middleware). */
export async function activityPage(env: Env): Promise<Response> {
	const presence = await loadPresence(env);
	const [expsR, appsR, actsR] = await env.DB.batch([
		env.DB.prepare(`SELECT * FROM remote_experiments ORDER BY status = 'closed', name`),
		env.DB.prepare('SELECT * FROM remote_applications'),
		env.DB.prepare('SELECT * FROM remote_actions ORDER BY at DESC LIMIT 5000'),
	]);
	const exps = expsR.results as unknown as ExperimentRow[];
	const apps = appsR.results as unknown as ApplicationRow[];
	const actions = actsR.results as unknown as ActionRow[];
	const cfData = await cloudflareActivity(env);
	const admins = new Set(adminEmails(env));
	const names = new Map<string, string>([...[...admins].map((e) => [e, ADMIN_PUBLIC_NAME] as [string, string]), ...apps.map((a) => [a.email.toLowerCase(), a.public_name ?? a.name] as [string, string])]);

	const blocks = exps.map((e) => {
		const rows = people(e, apps, actions, cfData.signIns, cfData.users, admins).map((p) => {
			const ins = p.signIns.slice(0, 3).map((s) => `${when(s.at)} UTC<br><small>${esc(s.ip)}${s.country ? ` · ${esc(s.country)}` : ''}${s.allowed ? '' : ' · <span class="bad">refused</span>'}</small>`).join('<br>');
			const more = p.signIns.length > 3 ? `<br><small>and ${p.signIns.length - 3} earlier</small>` : '';
			const act = p.lastAction ? `${when(p.lastAction.at)} UTC<br>${esc(p.lastAction.summary)}${p.lastAction.verified ? '' : ' <small class="bad">(identity not verified)</small>'}<br><small>${p.actions} change(s) recorded</small>` : '<small>none recorded</small>';
			return `<tr><td data-l="Public name"><b>${esc(p.name)}</b></td><td data-l="Email">${esc(p.email)}</td><td data-l="Sign-ins here">${ins || '<small>none in the log</small>'}${more}</td><td data-l="Last sign-in (any)">${p.lastLogin ? `${when(p.lastLogin)} UTC` : ''}</td><td data-l="Last change">${act}</td></tr>`;
		}).join('');
		return `<section class="exp"><h3>${esc(e.name)} <small>${esc(e.hostname)} · ${esc(e.status)}${e.ends_on ? ` · last day ${esc(e.ends_on)}, records deleted ${esc(new Date(Date.parse(`${e.ends_on}T00:00:00Z`) + KEEP_ACTIONS_DAYS * 864e5).toISOString().slice(0, 10))}` : ''}</small></h3>
<div class="scroll"><table class="cards"><thead><tr><th>Public name</th><th>Email</th><th>Sign-ins to this Pi (Cloudflare; newest 3)</th><th>Last Cloudflare sign-in (any app)</th><th>Last change</th></tr></thead><tbody>${rows || '<tr><td colspan="5">Nobody yet.</td></tr>'}</tbody></table></div></section>`;
	}).join('');

	const when16 = (iso: string) => esc(iso.slice(0, 16).replace('T', ' '));
	const timeBlocks = (await Promise.all(exps.map(async (e) => {
		const rows = await timeSpent(env, e, apps, presence, cfData.signIns);
		const consenting = rows.filter((r) => r.supervisorConsentAt).length;
		const trs = rows.map((r) => {
			const last = r.sessions.slice(-3).reverse().map((s) => `${when16(s.start)} to ${esc(s.end.slice(11, 16))} UTC · ${esc(duration(s.minutes))}${s.changes ? ` · ${s.changes} change(s)` : ''}`).join('<br>');
			const more = r.sessions.length > 3 ? `<br><small>and ${r.sessions.length - 3} earlier (all in the CSV)</small>` : '';
			return `<tr><td data-l="Public name"><b>${esc(r.name || '(no longer signed up)')}</b></td><td data-l="Email">${esc(r.email)}</td><td data-l="Total time"><b>${esc(duration(r.totalMinutes))}</b><br><small>${r.sessions.length} session(s)</small></td><td data-l="Latest sessions">${last || '<small>never connected</small>'}${more}</td><td data-l="Supervisor">${r.supervisorConsentAt ? `shares<br><small>agreed ${when16(r.supervisorConsentAt)} UTC</small>` : '<small>not shared</small>'}</td></tr>`;
		}).join('');
		return `<section class="exp"><h3>${esc(e.name)} <small>${esc(e.hostname)}</small></h3>
<p><a href="?csv=time&amp;experiment=${e.id}" download>Download the time record (CSV)</a> · <a href="?csv=supervisor&amp;experiment=${e.id}" download>Export for the supervisor (CSV): the ${consenting} who agreed to share</a></p>
<div class="scroll"><table class="cards"><thead><tr><th>Public name</th><th>Email</th><th>Total time</th><th>Latest sessions</th><th>Supervisor</th></tr></thead><tbody>${trs || '<tr><td colspan="5">Nobody yet.</td></tr>'}</tbody></table></div></section>`;
	}))).join('');

	const recent = actions.slice(0, 200).map((a) => `<tr><td data-l="When (UTC)">${when(a.at)}</td><td data-l="Who">${names.get(a.email) ? `<b>${esc(names.get(a.email)!)}</b><br>` : ''}<small>${esc(a.email)}</small></td><td data-l="What">${esc(a.summary)}${a.verified ? '' : ' <small class="bad">(identity not verified)</small>'}</td><td data-l="Pioreactor">${esc(a.unit ?? '')}${a.experiment ? `<br><small>${esc(a.experiment)}</small>` : ''}</td><td data-l="Pi / result"><small>${esc(a.hostname)}<br>${esc(String(a.status ?? ''))}</small></td></tr>`).join('');

	const body = `<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Remote access: activity</title>
<style>${STYLE}</style>
<p><a href="/admin/remote/">← Remote access</a></p>
<h1>Who signed in, and what they changed</h1>
<p class="help">Only the admins can see this page. Sign-ins (time, IP address, country) come from Cloudflare Access's own log; changes come from each Pi's audit proxy, which also writes them into the Pioreactor's experiment log under the person's public name (never their email address: that is only on this page). Records are kept until the experiment ends, then deleted within ${KEEP_ACTIONS_DAYS} days. Times are UTC.</p>
${cfData.errors.map((m) => `<p class="bad">${esc(m)}</p>`).join('')}
<h2>People</h2>
${blocks || '<p>No experiments yet.</p>'}
<h2>Time spent</h2>
<p class="help">Each minute in which a signed-in person's browser made a request to the bioreactor, or held its page or live video open, counts as one minute. Minutes less than ${SESSION_GAP_MINUTES} minutes apart make one session. A page left open in a background tab still counts, so read it as time connected, not time working; the changes column shows what they did. The bioreactor sends these by a hash of the email address; only this page puts names and addresses to them. Same retention as the rest.</p>
${timeBlocks || '<p>No experiments yet.</p>'}
<h2>Recent changes</h2>
<div class="scroll"><table class="cards"><thead><tr><th>When (UTC)</th><th>Who</th><th>What</th><th>Pioreactor / experiment</th><th>Pi / result</th></tr></thead><tbody>${recent || '<tr><td colspan="5">No changes recorded yet.</td></tr>'}</tbody></table></div>
</html>`;
	return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}
