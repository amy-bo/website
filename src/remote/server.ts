// Remote access (amybo.org/remote): applications, experiments, emails, the Access allow lists and deletion.
// Routes in functions/api/remote/ (public) and functions/api/admin/remote/ and functions/admin/remote/ (behind Cloudflare
// Access, with the admin JWT check in functions/api/admin/_middleware.ts and functions/admin/_middleware.ts).
//
// Privacy (Martin: "we'll only use their email addresses for login purposes and will delete them when we end the
// experiment"): an application holds the name, email, institution and course, the experiment wished for and why. The email
// address is used to sign in to the Pi (Cloudflare Access) and for the emails about the application. Ending an experiment
// (the admin's End experiment, or automatically the day after its last day) deletes every application for it, takes the
// addresses off the Access policy, signs those people out and deletes them from Zero Trust's user list; only anonymous
// counts are kept (remote_experiment_records). Unconfirmed applications go after 3 days, ones linked to no experiment after
// 180. The person can withdraw at any time from a link in every email, which deletes it straight away.
import { sendEmail } from '../../eventsandeye/src/email';
import { type Env as EventsEnv, isDev, notifyEmail, orgName, privacyUrl, siteUrl } from '../../eventsandeye/src/env';
import { verifyTurnstile } from '../../eventsandeye/src/turnstile';
import { base64url, base64urlDecode, cleanLine, escapeHtml, nowIso, randomToken } from '../../eventsandeye/src/util';
import { accessApiReady, AccessSyncError, type AccessEnv, removeUser, revokeAppSessions, syncAccess, type UserRemoval } from './access';
import {
	adminEmails, allowList, type ApplicationRow, checkAppId, checkApplication, checkDate, checkHostname, checkStatus, type ClassCodeRow, cleanCode,
	codeIsLive, type ExperimentRow, KEEP_WITHOUT_COURSE_DAYS, letsPeopleIn, MAX_BAD_CODES_PER_HOUR, MAX_BAD_CODES_PER_IP, MAX_JOINS_PER_HOUR,
	MAX_NEW_PER_HOUR, MAX_RESENDS, newClassCode, parseList, REMEMBER_COOKIE, REMEMBER_DAYS, RemoteError, sameList, UNCONFIRMED_DAYS, ukToday,
} from './core';

export interface Env extends EventsEnv, AccessEnv {}
export type Ctx = EventContext<Env, string, { adminEmail?: string }>;

/** The Turnstile widget's data-action on the apply form. */
export const TURNSTILE_ACTION = 'amybo-remote-apply';
/** Every application is answered after at least this long, so the time taken says nothing about the address. */
const MIN_MS = 1500;

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (e: RemoteError) => json({ ok: false, error: e.message, ...(e.field ? { field: e.field } : {}) }, e.status);

/** JSON errors for RemoteError, a generic 500 otherwise (details only in the log). */
export function handle(fn: (ctx: Ctx) => Promise<unknown>) {
	return async (ctx: Ctx): Promise<Response> => {
		try {
			const r = await fn(ctx);
			return r instanceof Response ? r : json(r);
		} catch (e) {
			if (e instanceof RemoteError) return fail(e);
			console.error('remote', e);
			return json({ ok: false, error: `Something went wrong. Please try again, or email ${notifyEmail(ctx.env)}.` }, 500);
		}
	};
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
	if (!(request.headers.get('content-type') || '').includes('application/json')) throw new RemoteError('Expected JSON.', 415);
	if (Number(request.headers.get('content-length')) > 20_000) throw new RemoteError('Request too large.', 413);
	const text = await request.text();
	if (text.length > 20_000) throw new RemoteError('Request too large.', 413);
	try {
		const v = JSON.parse(text);
		if (v && typeof v === 'object' && !Array.isArray(v)) return v;
	} catch {}
	throw new RemoteError('Invalid JSON.');
}

// ---------- links in emails ----------

/** confirm: the double opt-in link (3 days). withdraw: delete my application (a year: longer than any course). */
type Purpose = 'confirm' | 'withdraw';
const LIFETIME_S: Record<Purpose, number> = { confirm: UNCONFIRMED_DAYS * 86400, withdraw: 365 * 86400 };

async function hmacKey(env: Env) {
	if (!env.TOKEN_SECRET || env.TOKEN_SECRET.length < 32) throw new Error('TOKEN_SECRET is missing or too short');
	return crypto.subtle.importKey('raw', new TextEncoder().encode(env.TOKEN_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
/** `<application id>.<expiry>.<HMAC(TOKEN_SECRET, remote-purpose:id:expiry)>`: nothing stored, and unusable for Events&I's links. */
export async function makeToken(env: Env, purpose: Purpose, id: string, now = Date.now()) {
	const exp = (Math.floor(now / 1000) + LIFETIME_S[purpose]).toString(36);
	const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(`remote-${purpose}:${id}:${exp}`));
	return `${id}.${exp}.${base64url(new Uint8Array(sig))}`;
}
export async function readToken(env: Env, purpose: Purpose, token: unknown, now = Date.now()): Promise<string | null> {
	if (typeof token !== 'string' || token.length > 200) return null;
	const [id, exp, mac, ...rest] = token.split('.');
	if (rest.length || !mac || !/^[A-Za-z0-9_-]{16,64}$/.test(id) || !/^[0-9a-z]{1,10}$/.test(exp)) return null;
	let sig: Uint8Array<ArrayBuffer>;
	try {
		sig = new Uint8Array(base64urlDecode(mac));
	} catch {
		return null;
	}
	const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), sig, new TextEncoder().encode(`remote-${purpose}:${id}:${exp}`));
	return ok && parseInt(exp, 36) * 1000 > now ? id : null;
}
const pageUrl = async (env: Env, purpose: Purpose, id: string) => `${siteUrl(env)}/remote/${purpose}/?t=${await makeToken(env, purpose, id)}`;

// ---------- emails ----------

function emailHtml(lines: string[], button?: { href: string; label: string }, after: string[] = []): string {
	const p = (l: string) => `<p>${escapeHtml(l)}</p>`;
	const btn = button
		? `<p><a href="${escapeHtml(button.href)}" style="display:inline-block;background:#0069a0;color:#fff;text-decoration:none;font-weight:600;padding:.7rem 1.4rem;border-radius:999px">${escapeHtml(button.label)}</a></p><p style="color:#5d6c56;font-size:13px">Or paste this into your browser: ${escapeHtml(button.href)}</p>`
		: '';
	return `<div style="font-family:-apple-system,system-ui,Segoe UI,Roboto,Arial,sans-serif;font-size:16px;line-height:1.5;color:#132010;max-width:34rem">${lines.map(p).join('')}${btn}${after.map((l) => `<p style="color:#5d6c56;font-size:13px">${escapeHtml(l)}</p>`).join('')}</div>`;
}

const footer = (env: Env, withdraw: string) => [
	`Changed your mind? Withdraw your application, which deletes it: ${withdraw}`,
	`How we use your details: ${privacyUrl(env)}`,
	env.ORG_FOOTER || '',
].filter(Boolean);

const first = (name: string) => name.split(/\s+/)[0] || name;

async function sendConfirm(env: Env, app: Pick<ApplicationRow, 'id' | 'name' | 'email'>) {
	const href = await pageUrl(env, 'confirm', app.id);
	const lines = [`Hi ${first(app.name)},`, `Thanks for applying for remote access to an ${orgName(env)} electroPioreactor. Please confirm your email address so we can consider your application. The link works for ${UNCONFIRMED_DAYS} days.`, "If you didn't apply, ignore this email: the application is deleted unless it is confirmed."];
	const after = [`How we use your details: ${privacyUrl(env)}`, env.ORG_FOOTER || ''].filter(Boolean);
	await sendEmail(env, { to: app.email, subject: `Confirm your ${orgName(env)} remote access application`, text: `${lines.join('\n\n')}\n\nConfirm: ${href}\n\n${after.join('\n')}\n`, html: emailHtml(lines, { href, label: 'Confirm my application' }, after) });
}

async function sendAccess(env: Env, app: Pick<ApplicationRow, 'id' | 'name' | 'email' | 'public_name'>, exp: Pick<ExperimentRow, 'name' | 'hostname' | 'ends_on'>) {
	const href = `https://${exp.hostname}/`;
	const shown = app.public_name ?? app.name;
	const lines = [
		`Hi ${shown},`,
		`You now have access to the ${exp.name} electroPioreactor${exp.ends_on ? ` until the end of ${exp.ends_on}` : ''}.`,
		`Open ${href} and sign in with this email address (${app.email}). Cloudflare, which guards the bioreactor for us, emails you a one-time code each time: type it in, and you are in.`,
		'It controls real hardware with live cultures: please change only what your experiment needs, and tell us straight away if something looks wrong.',
		`Each change you make is written in the bioreactor's log under your public name, "${shown}", which everyone on the experiment can see. Your email address, sign-in times, IP address and country are seen only by the organiser. We keep these records until the experiment ends, then delete them within 30 days: ${privacyUrl(env)}#what-we-record-when-you-use-the-bioreactor`,
	];
	const after = footer(env, await pageUrl(env, 'withdraw', app.id));
	await sendEmail(env, { to: app.email, subject: `Your remote access: ${exp.name}`, text: `${lines.join('\n\n')}\n\nOpen the bioreactor: ${href}\n\n${after.join('\n')}\n`, html: emailHtml(lines, { href, label: 'Open the bioreactor' }, after) });
}

/** No name, address or reason in the organisers' mailbox: those stay on the admin page, and go when the experiment ends. */
async function notifyAdmins(env: Env, wish: string) {
	const lines = [`A new remote access application${wish ? ` for ${wish}` : ''} is waiting.`, `Assign or reject it on the admin page: ${siteUrl(env)}/admin/remote/`];
	await sendEmail(env, { to: notifyEmail(env), subject: 'New remote access application', text: `${lines.join('\n\n')}\n`, html: emailHtml(lines) });
}

// ---------- reads ----------

export const getExperiment = (env: Env, id: number) => env.DB.prepare('SELECT * FROM remote_experiments WHERE id = ?').bind(id).first<ExperimentRow>();
const getApplication = (env: Env, id: string) => env.DB.prepare('SELECT * FROM remote_applications WHERE id = ?').bind(id).first<ApplicationRow>();

/** The experiments the form offers: marked "offered" and not closed. */
export async function offeredExperiments(env: Env) {
	const r = await env.DB.prepare(`SELECT id, name, status, ends_on FROM remote_experiments WHERE offered = 1 AND status != 'closed' ORDER BY name`).all<Pick<ExperimentRow, 'id' | 'name' | 'status' | 'ends_on'>>();
	return r.results;
}

async function assignedEmails(env: Env, expId: number) {
	const r = await env.DB.prepare(`SELECT email FROM remote_applications WHERE experiment_id = ? AND status = 'approved'`).bind(expId).all<{ email: string }>();
	return r.results.map((x) => x.email);
}

/** Who the experiment's Access policy should let in now. */
export async function wantedList(env: Env, exp: ExperimentRow, now = new Date()) {
	return allowList(exp, await assignedEmails(env, exp.id), adminEmails(env), now);
}

export interface AccessState {
	/** api: written through the Cloudflare API; manual: paste `emails` into the policy by hand. */
	mode: 'api' | 'manual';
	emails: string[];
	inSync: boolean;
	error: string | null;
	others?: string[];
}

/**
 * Brings the experiment's Access policy in line with who should be let in. With the API configured and the experiment's
 * application id set, writes it; otherwise reports the list to paste. Failures are recorded on the experiment, not thrown.
 */
export async function refreshAccess(env: Env, expId: number, now = new Date()): Promise<AccessState | null> {
	const exp = await getExperiment(env, expId);
	if (!exp) return null;
	const emails = await wantedList(env, exp, now);
	if (!accessApiReady(env) || !exp.access_app_id) {
		const synced = parseList(exp.synced_emails);
		return { mode: 'manual', emails, inSync: !!synced && sameList(synced, emails), error: null };
	}
	try {
		const r = await syncAccess(env, exp.access_app_id, exp.hostname, emails);
		await env.DB.prepare('UPDATE remote_experiments SET synced_emails = ?, synced_at = ?, sync_error = NULL WHERE id = ?').bind(JSON.stringify(r.emails), nowIso(), exp.id).run();
		return { mode: 'api', emails, inSync: true, error: null, others: r.others };
	} catch (e) {
		const msg = e instanceof AccessSyncError ? e.message : 'Could not reach the Cloudflare API.';
		if (!(e instanceof AccessSyncError)) console.error('remote access sync', e);
		await env.DB.prepare('UPDATE remote_experiments SET sync_error = ? WHERE id = ?').bind(msg, exp.id).run();
		return { mode: 'api', emails, inSync: false, error: msg };
	}
}

// ---------- public API ----------

/** The experiments on offer. An open one also gives its sign-in address (the Pi's own, behind Cloudflare Access). */
export const getExperiments = handle(async ({ env }) => {
	const r = await env.DB.prepare(`SELECT * FROM remote_experiments WHERE offered = 1 AND status != 'closed' ORDER BY name`).all<ExperimentRow>();
	return { ok: true, experiments: r.results.map((e) => ({ id: e.id, name: e.name, status: e.status, ...(letsPeopleIn(e) ? { url: `https://${e.hostname}/` } : {}) })) };
});

const NAME_TAKEN = 'That public name is already taken. Please choose another.';
/** A public name is one person's: taken means another email address has it. */
async function nameFree(env: Env, key: string, email: string) {
	const other = await env.DB.prepare('SELECT 1 AS x FROM remote_applications WHERE name_key = ? AND email != ?').bind(key, email).first();
	if (other) throw new RemoteError(NAME_TAKEN, 409, 'public_name');
}

export const postApply = handle(async ({ env, request }) => {
	const started = Date.now();
	try {
		const body = await readBody(request);
		// Honeypot: people never see the "website" field. Pretend success, in the usual time, so bots learn nothing.
		if (typeof body.website === 'string' && body.website.trim() !== '') return { ok: true };
		const human = await verifyTurnstile(env, body['cf-turnstile-response'], request.headers.get('cf-connecting-ip'), new URL(request.url).hostname, TURNSTILE_ACTION);
		if (!human) throw new RemoteError('The spam check did not pass. Wait for the tick in the box above the button, then press Sign up again. If there is no box, a content blocker may be stopping it: allow challenges.cloudflare.com, or ask your lecturer for the class link.', 403, 'cf-turnstile-response');
		const offered = (await offeredExperiments(env)).map((e) => e.id);
		const input = checkApplication(body, offered);
		const now = nowIso();
		const existing = await env.DB.prepare('SELECT * FROM remote_applications WHERE email = ?').bind(input.email).first<ApplicationRow>();
		// The same answer whatever is on file, so the form cannot tell anyone whether an address has applied.
		if (existing && existing.status !== 'unconfirmed') return { ok: true };
		await nameFree(env, input.nameKey, input.email);
		if (existing) {
			// An unconfirmed application is replaced by the new one, a few times: each is an email to an unverified address.
			if (existing.resends >= MAX_RESENDS) return { ok: true };
			await env.DB.prepare(`UPDATE remote_applications SET name = ?, public_name = ?, name_key = ?, institution = ?, wish_experiment_id = ?, wish_text = ?, reason = ?, consent_at = ?, updated_at = ?, resends = resends + 1 WHERE id = ? AND status = 'unconfirmed'`)
				.bind(input.name, input.name, input.nameKey, input.institution, input.wish_experiment_id, input.wish_text, input.reason, now, now, existing.id).run();
			await env.DB.prepare('UPDATE remote_applications SET supervisor_consent_at = ? WHERE id = ?').bind(input.supervisor ? now : null, existing.id).run();
			await sendConfirm(env, { id: existing.id, name: input.name, email: input.email });
			return { ok: true };
		}
		const hourAgo = new Date(Date.now() - 3600_000).toISOString();
		const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM remote_applications WHERE created_at > ?').bind(hourAgo).first<{ n: number }>();
		if ((recent?.n ?? 0) >= MAX_NEW_PER_HOUR) throw new RemoteError('We are getting a lot of applications just now. Please try again in an hour.', 429);
		const id = randomToken(16);
		try {
			await env.DB.prepare(`INSERT INTO remote_applications (id, name, public_name, name_key, email, institution, wish_experiment_id, wish_text, reason, status, consent_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,'unconfirmed',?,?,?)`)
				.bind(id, input.name, input.name, input.nameKey, input.email, input.institution, input.wish_experiment_id, input.wish_text, input.reason, now, now, now).run();
		} catch (e) {
			// The same address submitted twice at once: the other submission's email is on its way.
			if (/UNIQUE/i.test(String(e)) && /name_key/.test(String(e))) throw new RemoteError(NAME_TAKEN, 409, 'public_name');
			if (/UNIQUE/i.test(String(e))) return { ok: true };
			throw e;
		}
		try {
			await env.DB.prepare('UPDATE remote_applications SET supervisor_consent_at = ? WHERE id = ?').bind(input.supervisor ? now : null, id).run();
			await sendConfirm(env, { id, name: input.name, email: input.email });
		} catch (e) {
			// Nobody can confirm an application whose email never went: don't keep their details.
			await env.DB.prepare(`DELETE FROM remote_applications WHERE id = ? AND status = 'unconfirmed'`).bind(id).run();
			throw e;
		}
		return { ok: true };
	} finally {
		const floor = isDev(env) && env.REGISTER_MIN_MS !== undefined && env.REGISTER_MIN_MS.trim() !== '' ? Number(env.REGISTER_MIN_MS) : MIN_MS;
		const left = started + floor - Date.now();
		if (left > 0) await new Promise((r) => setTimeout(r, left));
	}
});

// ---------- signing up with a class code ----------

/** A keyed hash of the caller's address, for counting wrong codes: the address itself is never stored. */
async function ipKey(env: Env, request: Request) {
	const ip = request.headers.get('cf-connecting-ip') || 'unknown';
	const mac = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(`remote-join-ip:${ip}`));
	return base64url(new Uint8Array(mac)).slice(0, 22);
}

/** The live class code `code`, with its experiment, if that experiment lets people in today. */
async function liveCode(env: Env, code: string, now = new Date()): Promise<{ code: ClassCodeRow; exp: ExperimentRow } | null> {
	if (!code) return null;
	const row = await env.DB.prepare('SELECT * FROM remote_class_codes WHERE code = ?').bind(code).first<ClassCodeRow>();
	if (!row || !codeIsLive(row, now)) return null;
	const exp = await getExperiment(env, row.experiment_id);
	return exp && letsPeopleIn(exp, now) ? { code: row, exp } : null;
}

/**
 * Brings the Access policy in line, and again if someone else signed up meanwhile: in a lecture many people sign up at
 * once, each writing the whole list, and the last write must be the full one.
 */
async function syncSettled(env: Env, expId: number): Promise<AccessState | null> {
	let state: AccessState | null = null;
	for (let i = 0; i < 4; i++) {
		state = await refreshAccess(env, expId);
		if (!state || !state.inSync || state.mode !== 'api') return state;
		const exp = await getExperiment(env, expId);
		if (!exp) return state;
		const want = await wantedList(env, exp);
		const have = parseList(exp.synced_emails);
		if (sameList(want, state.emails) && have && sameList(have, want)) return state;
	}
	return state;
}

/** The first-party cookie that remembers "this browser has signed up": only ever set when the person asks for it. */
function rememberCookie(env: Env, exp: Pick<ExperimentRow, 'id' | 'ends_on'> | null, now = new Date()): string {
	const attrs = `Path=/remote; SameSite=Lax${isDev(env) ? '' : '; Secure'}`;
	if (!exp) return `${REMEMBER_COOKIE}=; Max-Age=0; ${attrs}`;
	let seconds = REMEMBER_DAYS * 86400;
	if (exp.ends_on) seconds = Math.min(seconds, Math.max(3600, Math.floor((Date.parse(`${exp.ends_on}T00:00:00Z`) + 2 * 864e5 - now.getTime()) / 1000)));
	return `${REMEMBER_COOKIE}=${exp.id}; Max-Age=${seconds}; ${attrs}`;
}

const jsonWithCookie = (data: unknown, cookie: string | null) =>
	new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) } });

/**
 * POST /api/remote/join: sign up with a class code. A valid code makes it immediate: no approval, no confirmation email,
 * no spam check;
 * the address goes on the experiment's Access policy at once (Cloudflare's emailed one-time code then proves the person
 * owns it). The answer is the same whether or not the address had signed up before, and never changes a name in use.
 * `remember: true` (the person's own choice on the form) also sets the cookie.
 */
export const postJoin = handle(async ({ env, request }) => {
	const body = await readBody(request);
	if (typeof body.website === 'string' && body.website.trim() !== '') return { ok: true };
	// No Turnstile here: the class code is the gate (wrong ones are counted out below, and sign-ups are capped per hour).
	// A whole lecture room signs up at once, often from one address and with content blockers: a spam check that does
	// not load or finish in someone's browser must not keep them out when they hold a valid code (4 Dec: it did).
	const input = checkApplication(body, []);
	const hourAgo = new Date(Date.now() - 3600_000).toISOString();
	const who = await ipKey(env, request);
	const mine = await env.DB.prepare('SELECT COUNT(*) AS n FROM remote_join_attempts WHERE ip_key = ? AND at > ?').bind(who, hourAgo).first<{ n: number }>();
	const all = await env.DB.prepare('SELECT COUNT(*) AS n FROM remote_join_attempts WHERE at > ?').bind(hourAgo).first<{ n: number }>();
	if ((mine?.n ?? 0) >= MAX_BAD_CODES_PER_IP || (all?.n ?? 0) >= MAX_BAD_CODES_PER_HOUR) throw new RemoteError('Too many wrong class codes. Please wait an hour, or ask the organiser for the link.', 429, 'code');
	const live = await liveCode(env, cleanCode(body.code));
	if (!live) {
		await env.DB.prepare('INSERT INTO remote_join_attempts (ip_key, at) VALUES (?, ?)').bind(who, nowIso()).run();
		throw new RemoteError('That class code is not valid, or has expired. Check the link from your lecturer, or clear the code to apply without one.', 403, 'code');
	}
	// The course's rule for this code (set by the organiser): the supervisor-sharing box is needed, or optional.
	if (live.code.require_supervisor && !input.supervisor) throw new RemoteError('This course needs the second box ticked too: your course supervisor is sent your email and your sign-in and time record.', 400, 'supervisor');
	const { exp } = live;
	const now = nowIso();
	const answer = (ready: boolean) => jsonWithCookie({ ok: true, joined: true, ready, url: `https://${exp.hostname}/`, experiment: exp.id }, body.remember === true ? rememberCookie(env, exp) : null);
	const existing = await env.DB.prepare('SELECT * FROM remote_applications WHERE email = ?').bind(input.email).first<ApplicationRow>();
	// Already signed up, or taken off by the organiser: nothing changes, and the answer is the same.
	if (existing && (existing.status === 'approved' || existing.status === 'rejected')) return answer(true);
	await nameFree(env, input.nameKey, input.email);
	let id = existing?.id ?? '';
	try {
		if (existing) {
			// Applied without a code earlier, and not yet assigned: the code settles it.
			await env.DB.prepare(`UPDATE remote_applications SET name = ?, public_name = ?, name_key = ?, status = 'approved', experiment_id = ?, via_code = ?, consent_at = ?, decided_at = ?, updated_at = ?, access_emailed_at = NULL WHERE id = ?`)
				.bind(input.name, input.name, input.nameKey, exp.id, live.code.code, now, now, now, existing.id).run();
		} else {
			const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM remote_applications WHERE via_code IS NOT NULL AND created_at > ?').bind(hourAgo).first<{ n: number }>();
			if ((recent?.n ?? 0) >= MAX_JOINS_PER_HOUR) throw new RemoteError('A lot of people are signing up just now. Please try again in a few minutes.', 429);
			id = randomToken(16);
			await env.DB.prepare(`INSERT INTO remote_applications (id, name, public_name, name_key, email, institution, wish_experiment_id, reason, status, experiment_id, via_code, consent_at, decided_at, created_at, updated_at) VALUES (?,?,?,?,?,'',?,'','approved',?,?,?,?,?,?)`)
				.bind(id, input.name, input.name, input.nameKey, input.email, exp.id, exp.id, live.code.code, now, now, now, now).run();
		}
	} catch (e) {
		if (/UNIQUE/i.test(String(e)) && /name_key/.test(String(e))) throw new RemoteError(NAME_TAKEN, 409, 'public_name');
		// The same address submitted twice at once: the other submission has signed it up.
		if (/UNIQUE/i.test(String(e))) return answer(true);
		throw e;
	}
	await env.DB.prepare('UPDATE remote_applications SET supervisor_consent_at = ? WHERE id = ?').bind(input.supervisor ? now : null, id).run();
	const access = await syncSettled(env, exp.id);
	try {
		// The link to withdraw, and what is recorded. Signing in does not depend on it.
		await sendAccess(env, { id, name: input.name, public_name: input.name, email: input.email }, exp);
		await env.DB.prepare('UPDATE remote_applications SET access_emailed_at = ? WHERE id = ?').bind(nowIso(), id).run();
	} catch (e) {
		console.error('remote: access email failed', e);
	}
	return answer(!!access?.inSync);
});

/**
 * POST /api/remote/remember: {remember: true} sets the cookie for the open experiment (the person pressed "Consent to
 * cookies to bypass future logins"); {remember: false} removes it. It holds only the experiment's number.
 */
export const postRemember = handle(async ({ env, request }) => {
	const body = await readBody(request);
	if (body.remember !== true) return jsonWithCookie({ ok: true, remembered: false }, rememberCookie(env, null));
	const open = (await env.DB.prepare(`SELECT * FROM remote_experiments WHERE status = 'open' ORDER BY id`).all<ExperimentRow>()).results.filter((e) => letsPeopleIn(e));
	const exp = open.find((e) => e.id === Number(body.experiment)) ?? (open.length === 1 ? open[0] : open.find((e) => e.offered) ?? null);
	if (!exp) throw new RemoteError('No experiment is open just now.', 409);
	return jsonWithCookie({ ok: true, remembered: true, url: `https://${exp.hostname}/` }, rememberCookie(env, exp));
});

/**
 * GET /remote (functions/remote/_middleware.ts): a browser that carries the cookie goes straight to its experiment's sign-in,
 * while that experiment is open. /remote/?form always shows the page (to sign up again, or forget the browser).
 */
export async function remoteGate(ctx: { env: Env; request: Request; next: () => Promise<Response> }): Promise<Response> {
	const url = new URL(ctx.request.url);
	const m = new RegExp(`(?:^|;\\s*)${REMEMBER_COOKIE}=(\\d{1,9})(?:;|$)`).exec(ctx.request.headers.get('cookie') ?? '');
	if (!m || url.searchParams.has('form')) return ctx.next();
	try {
		const exp = await getExperiment(ctx.env, Number(m[1]));
		if (exp && letsPeopleIn(exp)) return new Response(null, { status: 302, headers: { location: `https://${exp.hostname}/`, 'cache-control': 'no-store' } });
	} catch (e) {
		console.error('remote gate', e);
		return ctx.next();
	}
	// The experiment has ended: the cookie has done its job.
	const res = await ctx.next();
	const out = new Response(res.body, res);
	out.headers.append('set-cookie', rememberCookie(ctx.env, null));
	return out;
}

/** POST only (behind a button on the page), so link scanners that open emailed links cannot confirm. */

export const postConfirm = handle(async ({ env, request }) => {
	const { t } = await readBody(request);
	const id = await readToken(env, 'confirm', t);
	const app = id ? await getApplication(env, id) : null;
	if (!app) throw new RemoteError('This link is not valid any more. Please apply again.', 404);
	if (app.status !== 'unconfirmed') return { ok: true, already: true };
	const now = nowIso();
	await env.DB.prepare(`UPDATE remote_applications SET status = 'pending', confirmed_at = ?, updated_at = ? WHERE id = ? AND status = 'unconfirmed'`).bind(now, now, app.id).run();
	const wish = app.wish_experiment_id ? (await getExperiment(env, app.wish_experiment_id))?.name ?? '' : app.wish_text ?? '';
	try {
		await notifyAdmins(env, wish);
	} catch (e) {
		// The application is confirmed and on the admin page either way.
		console.error('remote: admin notification failed', e);
	}
	return { ok: true, already: false };
});

/** Deletes the application at once, and takes the person off the Pi's allow list. */
export const postWithdraw = handle(async ({ env, request }) => {
	const { t } = await readBody(request);
	const id = (await readToken(env, 'withdraw', t)) ?? (await readToken(env, 'confirm', t));
	const app = id ? await getApplication(env, id) : null;
	if (!app) return { ok: true, already: true };
	await env.DB.prepare('DELETE FROM remote_applications WHERE id = ?').bind(app.id).run();
	if (app.experiment_id) {
		const access = await refreshAccess(env, app.experiment_id);
		if (app.status === 'approved') await signOut(env, [app.email]);
		if (access && !access.inSync) {
			// Cloudflare still lets them in until the policy is updated by hand: tell the organisers now.
			const lines = ['Someone has withdrawn their remote access application, which has been deleted.', `Their address is still in the Access policy until you update it: open ${siteUrl(env)}/admin/remote/ and follow the steps for that experiment.`];
			await sendEmail(env, { to: notifyEmail(env), subject: 'Remote access withdrawn: update the Access policy', text: `${lines.join('\n\n')}\n`, html: emailHtml(lines) }).catch((e) => console.error('remote: withdraw notification failed', e));
		}
	}
	return { ok: true, already: false };
});

// ---------- admin API ----------

const num = (v: unknown, field: string) => {
	const n = Number(v);
	if (!Number.isInteger(n) || n <= 0) throw new RemoteError(`Missing ${field}.`, 400, field);
	return n;
};

async function emailAccessLinks(env: Env, exp: ExperimentRow) {
	const r = await env.DB.prepare(`SELECT * FROM remote_applications WHERE experiment_id = ? AND status = 'approved' AND access_emailed_at IS NULL`).bind(exp.id).all<ApplicationRow>();
	let sent = 0;
	for (const app of r.results) {
		await sendAccess(env, app, exp);
		await env.DB.prepare('UPDATE remote_applications SET access_emailed_at = ? WHERE id = ?').bind(nowIso(), app.id).run();
		sent++;
	}
	return sent;
}

export const postAdmin = handle(async ({ env, request }) => {
	const b = await readBody(request);
	const now = nowIso();
	switch (b.action) {
		case 'experiment.save': {
			const name = cleanLine(b.name, 80);
			if (!name) throw new RemoteError('Give the experiment a name.', 400, 'name');
			const hostname = checkHostname(b.hostname);
			const status = checkStatus(b.status);
			const ends_on = checkDate(b.ends_on);
			const appId = checkAppId(b.access_app_id);
			const offered = b.offered === false || b.offered === 'false' || b.offered === 0 ? 0 : 1;
			const clash = await env.DB.prepare('SELECT id FROM remote_experiments WHERE hostname = ? AND id != ?').bind(hostname, Number(b.id) || 0).first<{ id: number }>();
			if (clash) throw new RemoteError(`Another experiment already uses ${hostname}.`, 409, 'hostname');
			let id: number;
			if (b.id) {
				id = num(b.id, 'id');
				const before = await getExperiment(env, id);
				if (!before) throw new RemoteError('No such experiment.', 404);
				// A new address or application starts unsynced: what was written belonged to the old one.
				const moved = before.hostname !== hostname || before.access_app_id !== appId;
				await env.DB.prepare(`UPDATE remote_experiments SET name = ?, hostname = ?, status = ?, offered = ?, ends_on = ?, access_app_id = ?, updated_at = ?${moved ? ', synced_emails = NULL, synced_at = NULL, sync_error = NULL' : ''} WHERE id = ?`)
					.bind(name, hostname, status, offered, ends_on, appId, now, id).run();
			} else {
				const r = await env.DB.prepare(`INSERT INTO remote_experiments (name, hostname, status, offered, ends_on, access_app_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?) RETURNING id`)
					.bind(name, hostname, status, offered, ends_on, appId, now, now).first<{ id: number }>();
				id = r!.id;
			}
			return { ok: true, id, access: await refreshAccess(env, id) };
		}
		case 'experiment.sync':
			return { ok: true, access: await refreshAccess(env, num(b.id, 'id')) };
		case 'experiment.mark_synced': {
			// Manual mode: the admin has pasted the list shown into the policy.
			const exp = await getExperiment(env, num(b.id, 'id'));
			if (!exp) throw new RemoteError('No such experiment.', 404);
			const emails = await wantedList(env, exp);
			await env.DB.prepare('UPDATE remote_experiments SET synced_emails = ?, synced_at = ?, sync_error = NULL WHERE id = ?').bind(JSON.stringify(emails), now, exp.id).run();
			return { ok: true };
		}
		case 'experiment.email_links': {
			const exp = await getExperiment(env, num(b.id, 'id'));
			if (!exp) throw new RemoteError('No such experiment.', 404);
			if (!letsPeopleIn(exp)) throw new RemoteError('Open the experiment first (status open, and not past its last day).', 409);
			const synced = parseList(exp.synced_emails);
			if (!synced || !sameList(synced, await wantedList(env, exp))) throw new RemoteError('The Access policy is not up to date yet: sync it (or paste the list and mark it done) first, so the links work.', 409);
			return { ok: true, sent: await emailAccessLinks(env, exp) };
		}
		case 'application.assign': {
			const app = await getApplication(env, String(b.id ?? ''));
			if (!app) throw new RemoteError('No such application.', 404);
			if (app.status === 'unconfirmed') throw new RemoteError('That person has not confirmed their email address yet.', 409);
			const exp = await getExperiment(env, num(b.experiment_id, 'experiment_id'));
			if (!exp) throw new RemoteError('No such experiment.', 404);
			if (exp.status === 'closed') throw new RemoteError('That experiment is closed: set it to planned or open first.', 409);
			const moved = app.experiment_id !== exp.id;
			await env.DB.prepare(`UPDATE remote_applications SET status = 'approved', experiment_id = ?, decided_at = ?, updated_at = ?${moved ? ', access_emailed_at = NULL' : ''} WHERE id = ?`).bind(exp.id, now, now, app.id).run();
			if (moved && app.experiment_id) await refreshAccess(env, app.experiment_id);
			const access = await refreshAccess(env, exp.id);
			// Emailed straight away only when Cloudflare has the new list; otherwise from "Email access links" once it does.
			const emailed = access?.mode === 'api' && access.inSync && letsPeopleIn(exp) ? await emailAccessLinks(env, exp) : 0;
			return { ok: true, access, emailed };
		}
		case 'application.unassign':
		case 'application.reject':
		case 'application.delete': {
			const app = await getApplication(env, String(b.id ?? ''));
			if (!app) throw new RemoteError('No such application.', 404);
			if (b.action === 'application.delete') await env.DB.prepare('DELETE FROM remote_applications WHERE id = ?').bind(app.id).run();
			else
				await env.DB.prepare(`UPDATE remote_applications SET status = ?, experiment_id = NULL, access_emailed_at = NULL, decided_at = ?, updated_at = ? WHERE id = ?`)
					.bind(b.action === 'application.reject' ? 'rejected' : 'pending', now, now, app.id).run();
			const access = app.experiment_id ? await refreshAccess(env, app.experiment_id) : null;
			const cloudflare = app.status === 'approved' ? await signOut(env, [app.email]) : null;
			return { ok: true, access, cloudflare };
		}
		case 'code.create': {
			// A new random code for the experiment; any earlier one stops working at once.
			const exp = await getExperiment(env, num(b.id, 'id'));
			if (!exp) throw new RemoteError('No such experiment.', 404);
			if (exp.status === 'closed') throw new RemoteError('That experiment is closed: set it to planned or open first.', 409);
			const expires = checkDate(b.expires_on) ?? exp.ends_on;
			if (!expires) throw new RemoteError('Give the code a last day (or set the last day of the course).', 400, 'expires_on');
			if (expires < ukToday()) throw new RemoteError('The last day is in the past.', 400, 'expires_on');
			const code = newClassCode();
			await env.DB.batch([
				env.DB.prepare('UPDATE remote_class_codes SET revoked_at = ? WHERE experiment_id = ? AND revoked_at IS NULL').bind(now, exp.id),
				env.DB.prepare('INSERT INTO remote_class_codes (code, experiment_id, expires_on, created_at, require_supervisor) VALUES (?,?,?,?,?)').bind(code, exp.id, expires, now, b.require_supervisor === false ? 0 : 1),
			]);
			return { ok: true, code, expires_on: expires };
		}
		case 'code.supervisor': {
			// Whether signing up with this code needs the supervisor-sharing box ticked. People already signed up are not changed.
			const r = await env.DB.prepare('UPDATE remote_class_codes SET require_supervisor = ? WHERE code = ? AND revoked_at IS NULL').bind(b.required === false ? 0 : 1, cleanCode(b.code)).run();
			if (!r.meta.changes) throw new RemoteError('No such live code.', 404);
			return { ok: true };
		}
		case 'code.revoke': {
			const code = cleanCode(b.code);
			const r = await env.DB.prepare('UPDATE remote_class_codes SET revoked_at = ? WHERE code = ? AND revoked_at IS NULL').bind(now, code).run();
			if (!r.meta.changes) throw new RemoteError('No such live code.', 404);
			return { ok: true, revoked: true };
		}
		case 'experiment.end': {
			const id = num(b.id, 'id');
			if (b.confirm !== true) throw new RemoteError('Confirm ending the experiment.', 400);
			const r = await endExperiment(env, id, 'admin');
			if (!r) throw new RemoteError('No such experiment.', 404);
			return { ok: true, ...r };
		}
		default:
			throw new RemoteError('Unknown action.');
	}
});

// ---------- ending an experiment, and deletion (cron) ----------

/** People's addresses that are not the admins': only those are signed out and deleted in Cloudflare. */
const notAdmins = (env: Env, emails: string[]) => {
	const admins = new Set(adminEmails(env));
	return [...new Set(emails.map((e) => e.toLowerCase()))].filter((e) => !admins.has(e));
};

/** Ends these people's Access sessions and deletes them from Zero Trust's user list, when the API is set up. */
async function signOut(env: Env, emails: string[]): Promise<UserRemoval[] | null> {
	const people = notAdmins(env, emails);
	if (!accessApiReady(env) || !people.length) return null;
	const out: UserRemoval[] = [];
	for (const e of people) out.push(await removeUser(env, e));
	return out;
}

export interface EndResult {
	counts: { applications: number; assigned: number; rejected: number; unconfirmed: number };
	access: AccessState | null;
	/** Everyone's sessions for the Pi's Access application ended. */
	sessionsRevoked: boolean;
	/** Addresses Cloudflare still holds and the admin must remove by hand (shown once, never stored). */
	removeByHand: string[];
	/** What to do in Cloudflare by hand, if anything. */
	steps: string[];
}

/**
 * Ends an experiment: closes it; deletes every application for it (assigned, waiting, rejected or unconfirmed); keeps only
 * anonymous counts; brings its Access policy down to the admins; signs everyone out of its Access application; and
 * deletes the people who were let in from Zero Trust's user list. Whatever Cloudflare could not do is returned as steps,
 * with the addresses to remove (from memory: they are already gone from the database).
 */
export async function endExperiment(env: Env, id: number, by: 'admin' | 'automatic', now = new Date()): Promise<EndResult | null> {
	const exp = await getExperiment(env, id);
	if (!exp) return null;
	const apps = (await env.DB.prepare('SELECT * FROM remote_applications WHERE experiment_id = ?1 OR (experiment_id IS NULL AND wish_experiment_id = ?1)').bind(id).all<ApplicationRow>()).results;
	const assigned = apps.filter((a) => a.status === 'approved' && a.experiment_id === id).map((a) => a.email);
	// Whoever the policy may still hold: the assigned people, and anyone on the list last written to it.
	const inCloudflare = notAdmins(env, [...assigned, ...(parseList(exp.synced_emails) ?? [])]);
	const counts = {
		applications: apps.filter((a) => a.status !== 'unconfirmed').length,
		assigned: assigned.length,
		rejected: apps.filter((a) => a.status === 'rejected').length,
		unconfirmed: apps.filter((a) => a.status === 'unconfirmed').length,
	};
	const at = now.toISOString();
	await env.DB.batch([
		env.DB.prepare('DELETE FROM remote_applications WHERE experiment_id = ?1 OR (experiment_id IS NULL AND wish_experiment_id = ?1)').bind(id),
		env.DB.prepare('DELETE FROM remote_class_codes WHERE experiment_id = ?').bind(id),
		// Ended early: today becomes its last day, so the records kept "until the experiment ends, then 30 days" go 30 days from now.
		env.DB.prepare(`UPDATE remote_experiments SET status = 'closed', offered = 0, synced_emails = NULL, sync_error = NULL, updated_at = ?1, ends_on = CASE WHEN ends_on IS NULL OR ends_on > ?3 THEN ?3 ELSE ends_on END WHERE id = ?2`).bind(at, id, ukToday(now)),
		env.DB.prepare('INSERT INTO remote_experiment_records (experiment_id, ended_at, ended_by, applications, assigned, rejected, unconfirmed) VALUES (?,?,?,?,?,?,?)')
			.bind(id, at, by, counts.applications, counts.assigned, counts.rejected, counts.unconfirmed),
	]);
	const access = await refreshAccess(env, id, now);
	const steps: string[] = [];
	let sessionsRevoked = false;
	let removeByHand: string[] = [];
	const admins = adminEmails(env).join(', ');
	if (!access?.inSync) steps.push(`In Zero Trust → Access → Applications → the application for ${exp.hostname} → its "AMYBO remote" policy, set the Emails to only: ${admins}.`);
	if (accessApiReady(env) && exp.access_app_id) {
		try {
			await revokeAppSessions(env, exp.access_app_id);
			sessionsRevoked = true;
		} catch (e) {
			console.error('remote: revoking sessions failed', e instanceof Error ? e.message : e);
		}
		const removed = await signOut(env, inCloudflare) ?? [];
		removeByHand = removed.filter((r) => !r.removed || !r.revoked).map((r) => r.email);
		if (removeByHand.length) steps.push(`The API token could not remove these from Zero Trust → My Team → Users (it needs "Access: Users Edit" and "Access: Organizations, Identity Providers, and Groups Revoke"): open each, click Revoke sessions, then remove the user.`);
	} else {
		removeByHand = inCloudflare;
		if (inCloudflare.length) steps.push('In Zero Trust → My Team → Users, open each of these people, click Revoke sessions, then remove the user.');
	}
	if (!sessionsRevoked) steps.push(`In Zero Trust → Access → Applications → the application for ${exp.hostname}, click Revoke existing tokens.`);
	if (by === 'automatic' && steps.length) {
		// No addresses in the email: they are deleted. The steps say where to look.
		const lines = [`The experiment "${exp.name}" ended automatically after its last day: its ${counts.applications} application(s) have been deleted, and only the counts are kept.`, 'Still to do by hand in Cloudflare:', ...steps.map((x) => `• ${x.replace(/: [^:]*@.*$/, '.')}`), removeByHand.length ? `${removeByHand.length} person(s) to remove from Zero Trust → My Team → Users: those who signed in to ${exp.hostname}.` : ''].filter(Boolean);
		await sendEmail(env, { to: notifyEmail(env), subject: `Remote access: ${exp.name} has ended`, text: `${lines.join('\n\n')}\n`, html: emailHtml(lines) }).catch((e) => console.error('remote: end notification failed', e));
	}
	return { counts, access, sessionsRevoked, removeByHand, steps };
}

/**
 * Run by the cron Worker (hourly): ends every experiment whose last day has passed (so its applications and addresses go
 * the day after, even if nobody presses End experiment), deletes unconfirmed applications after 3 days and those linked
 * to no experiment after 180, deletes action records 30 days after the last day, then brings every experiment's Access
 * policy in line.
 */
export async function purge(env: Env, now = new Date()) {
	const iso = (days: number) => new Date(now.getTime() - days * 864e5).toISOString();
	const has = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_experiment_records'`).first();
	if (!has) return { ended: 0, unconfirmed: 0, unlinked: 0, synced: 0, failed: 0, actions: 0 };
	let ended = 0;
	const due = (await env.DB.prepare(
		`SELECT id FROM remote_experiments e WHERE e.ends_on IS NOT NULL AND e.ends_on < ?1
			AND (e.status != 'closed' OR EXISTS (SELECT 1 FROM remote_applications a WHERE a.experiment_id = e.id OR (a.experiment_id IS NULL AND a.wish_experiment_id = e.id)))`,
	).bind(ukToday(now)).all<{ id: number }>()).results;
	for (const d of due) if (await endExperiment(env, d.id, 'automatic', now)) ended++;
	const a = await env.DB.prepare(`DELETE FROM remote_applications WHERE status = 'unconfirmed' AND created_at < ?`).bind(iso(UNCONFIRMED_DAYS)).run();
	const b = await env.DB.prepare(`DELETE FROM remote_applications WHERE experiment_id IS NULL AND wish_experiment_id IS NULL AND created_at < ?`).bind(iso(KEEP_WITHOUT_COURSE_DAYS)).run();
	// Action records (who changed what on a Pi): kept 30 days after the experiment's last day, so they outlast the
	// applications (deleted the day after it) long enough for any follow-up; records for no known Pi go after 180 days.
	let actions = 0;
	const hasActions = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_actions'`).first();
	if (hasActions) {
		const keepFrom = new Date(now.getTime() - 30 * 864e5).toISOString().slice(0, 10);
		const c = await env.DB.prepare(`DELETE FROM remote_actions WHERE hostname IN (SELECT lower(hostname) FROM remote_experiments WHERE ends_on IS NOT NULL AND ends_on <= ?)`).bind(keepFrom).run();
		const o = await env.DB.prepare(`DELETE FROM remote_actions WHERE hostname NOT IN (SELECT lower(hostname) FROM remote_experiments) AND at < ?`).bind(iso(KEEP_WITHOUT_COURSE_DAYS)).run();
		actions = (c.meta.changes ?? 0) + (o.meta.changes ?? 0);
	}
	// Time-spent records: the same rule as the action records.
	const hasPresence = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_presence'`).first();
	if (hasPresence) {
		const keepFrom = new Date(now.getTime() - 30 * 864e5).toISOString().slice(0, 10);
		await env.DB.prepare(`DELETE FROM remote_presence WHERE hostname IN (SELECT lower(hostname) FROM remote_experiments WHERE ends_on IS NOT NULL AND ends_on <= ?)`).bind(keepFrom).run();
		await env.DB.prepare(`DELETE FROM remote_presence WHERE hostname NOT IN (SELECT lower(hostname) FROM remote_experiments) AND minute < ?`).bind(iso(KEEP_WITHOUT_COURSE_DAYS)).run();
	}
	// Wrong class codes are counted for an hour; nothing about them is kept past a day.
	const hasAttempts = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_join_attempts'`).first();
	if (hasAttempts) await env.DB.prepare('DELETE FROM remote_join_attempts WHERE at < ?').bind(iso(1)).run();
	let synced = 0, failed = 0;
	const exps = (await env.DB.prepare('SELECT * FROM remote_experiments').all<ExperimentRow>()).results;
	for (const exp of exps) {
		const want = await wantedList(env, exp, now);
		const have = parseList(exp.synced_emails);
		if (have && sameList(have, want)) continue;
		if (!accessApiReady(env) || !exp.access_app_id) {
			if (have) console.warn(`remote: the Access policy for ${exp.hostname} is out of date; the admin page shows the list to paste.`);
			continue;
		}
		const r = await refreshAccess(env, exp.id, now);
		if (r?.inSync) synced++;
		else failed++;
	}
	return { ended, unconfirmed: a.meta.changes ?? 0, unlinked: b.meta.changes ?? 0, synced, failed, actions };
}
