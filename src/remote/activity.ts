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

	const recent = actions.slice(0, 200).map((a) => `<tr><td data-l="When (UTC)">${when(a.at)}</td><td data-l="Who">${names.get(a.email) ? `<b>${esc(names.get(a.email)!)}</b><br>` : ''}<small>${esc(a.email)}</small></td><td data-l="What">${esc(a.summary)}${a.verified ? '' : ' <small class="bad">(identity not verified)</small>'}</td><td data-l="Pioreactor">${esc(a.unit ?? '')}${a.experiment ? `<br><small>${esc(a.experiment)}</small>` : ''}</td><td data-l="Pi / result"><small>${esc(a.hostname)}<br>${esc(String(a.status ?? ''))}</small></td></tr>`).join('');

	const body = `<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Remote access: activity</title>
<style>${STYLE}</style>
<p><a href="/admin/remote/">← Remote access</a></p>
<h1>Who signed in, and what they changed</h1>
<p class="help">Only the admins can see this page. Sign-ins (time, IP address, country) come from Cloudflare Access's own log; changes come from each Pi's audit proxy, which also writes them into the Pioreactor's experiment log under the person's public name (never their email address: that is only on this page). Records are kept until the experiment ends, then deleted within ${KEEP_ACTIONS_DAYS} days. Times are UTC.</p>
${cfData.errors.map((m) => `<p class="bad">${esc(m)}</p>`).join('')}
<h2>People</h2>
${blocks || '<p>No experiments yet.</p>'}
<h2>Recent changes</h2>
<div class="scroll"><table class="cards"><thead><tr><th>When (UTC)</th><th>Who</th><th>What</th><th>Pioreactor / experiment</th><th>Pi / result</th></tr></thead><tbody>${recent || '<tr><td colspan="5">No changes recorded yet.</td></tr>'}</tbody></table></div>
</html>`;
	return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}
