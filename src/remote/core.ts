// Remote access to electroPioreactors (amybo.org/remote): the pure parts. People apply on the public page, confirm their
// email, and an admin assigns them to an experiment. Each experiment's Pi sits behind a Cloudflare Tunnel at its own
// hostname, guarded by a Cloudflare Access application whose allow list is the experiment's assigned people (plus the
// admins). Nobody signs in to this site: Cloudflare Access does the login, with a one-time code emailed by Cloudflare.
import { cleanLine, cleanText, EMAIL_RE } from '../../eventsandeye/src/util';

export type ExperimentStatus = 'planned' | 'open' | 'closed';
export type ApplicationStatus = 'unconfirmed' | 'pending' | 'approved' | 'rejected';

export interface ExperimentRow {
	id: number;
	name: string;
	hostname: string;
	status: ExperimentStatus;
	offered: number;
	ends_on: string | null;
	access_app_id: string | null;
	synced_emails: string | null;
	synced_at: string | null;
	sync_error: string | null;
	created_at: string;
	updated_at: string;
}

export interface ApplicationRow {
	id: string;
	name: string;
	email: string;
	institution: string;
	wish_experiment_id: number | null;
	wish_text: string | null;
	reason: string;
	status: ApplicationStatus;
	experiment_id: number | null;
	consent_at: string;
	created_at: string;
	updated_at: string;
	confirmed_at: string | null;
	decided_at: string | null;
	access_emailed_at: string | null;
	resends: number;
	/** Shown to others on the experiment and in the bioreactor's log, in place of the email address. */
	public_name: string | null;
	name_key: string | null;
	/** The class code they signed up with, if any. */
	via_code: string | null;
	/** When they agreed to their email and sign-in and time record going to their course supervisor (null: they did not). */
	supervisor_consent_at: string | null;
}

export interface ClassCodeRow {
	code: string;
	experiment_id: number;
	expires_on: string;
	created_at: string;
	revoked_at: string | null;
	/** 1: signing up with this code needs the supervisor-sharing box ticked. */
	require_supervisor: number;
}

/** Days an unconfirmed application is kept (its confirm link's lifetime). */
export const UNCONFIRMED_DAYS = 3;
/** Days an application is kept when it is linked to no experiment (it named none, and nobody assigned it). Applications
 * for an experiment are deleted when the experiment ends: by the admin's End experiment, or the day after its last day. */
export const KEEP_WITHOUT_COURSE_DAYS = 180;
/** Confirmation emails one address can be sent before it is left alone (until the application lapses). */
export const MAX_RESENDS = 3;
/** New applications accepted per hour from everyone together: a flood stops here, not in the admins' inbox. */
export const MAX_NEW_PER_HOUR = 60;

/** Wrong class codes one address may send in an hour before it is refused. A lecture room shares one address, so only
 * wrong codes count, never successful sign-ups. Raised from 10 to 100 for the 4 Dec 2026 class (about 20 students on one
 * campus address); to go back, set 10 here (TODO.md). */
export const MAX_BAD_CODES_PER_IP = 100;
/** Wrong class codes from everyone together in an hour before all sign-ups by code pause. At this rate, guessing one
 * 8-character code (36^8, about 2.8 × 10^12) would take millions of years. */
export const MAX_BAD_CODES_PER_HOUR = 500; // was 200 before 4 Dec 2026: kept above the per-address limit
/** Sign-ups by class code accepted per hour: more than any class, few enough to stop a flood. */
export const MAX_JOINS_PER_HOUR = 300;
/** Days the "this browser has signed up" cookie lasts at most (it also ends the day after the experiment's last day). */
export const REMEMBER_DAYS = 180;
export const REMEMBER_COOKIE = 'amybo_remote';

export class RemoteError extends Error {
	readonly status: number;
	readonly field?: string;
	constructor(message: string, status = 400, field?: string) {
		super(message);
		this.status = status;
		this.field = field;
	}
}

const truthy = (v: unknown) => v === true || v === 'on' || v === 'true' || v === '1' || v === 1;

const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
export const CODE_LENGTH = 8;

/** A random class code: 8 characters from A–Z and 0–9, each drawn evenly (36^8, about 2.8 × 10^12 possibilities). */
export function newClassCode(): string {
	let out = '';
	while (out.length < CODE_LENGTH) {
		const bytes = crypto.getRandomValues(new Uint8Array(16));
		// 252 = 7 × 36: bytes above it would make some characters likelier than others.
		for (const b of bytes) if (b < 252 && out.length < CODE_LENGTH) out += CODE_ALPHABET[b % 36];
	}
	return out;
}

/** A class code as typed or taken from a link: upper case, letters and digits only. '' when there is none. */
export function cleanCode(v: unknown): string {
	const s = String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
	return s.length >= 6 && s.length <= 16 ? s : '';
}

/** Names nobody may take: the bioreactor's log uses "remote user …" for people it cannot name, and "AMYBO admin". */
const RESERVED = /^(remote user|amybo|admin|administrator|organiser|organizer|pioreactor|system)\b/;

/**
 * The public user name: 2 to 24 letters, digits, spaces, hyphens or underscores. Shown to everyone on the experiment and
 * written in the bioreactor's log, so nothing that could be markup or an address. `key` (lower case) must be unique.
 */
export function checkPublicName(v: unknown): { name: string; key: string } {
	const name = String(v ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
	const n = [...name].length;
	if (n < 2 || n > 24) throw new RemoteError('Choose a public name of 2 to 24 characters.', 400, 'public_name');
	if (!/^[\p{L}\p{N} _-]+$/u.test(name)) throw new RemoteError('Use only letters, numbers, spaces, hyphens and underscores in your public name.', 400, 'public_name');
	const key = name.toLowerCase();
	if (RESERVED.test(key)) throw new RemoteError('That name is reserved. Please choose another.', 400, 'public_name');
	return { name, key };
}

/** Whether a class code lets people sign up today: not revoked, and not past its last day (UK date). */
export function codeIsLive(c: Pick<ClassCodeRow, 'expires_on' | 'revoked_at'>, now = new Date()): boolean {
	return !c.revoked_at && ukToday(now) <= c.expires_on;
}

export interface ApplicationInput {
	name: string;
	nameKey: string;
	/** The optional second box: share my email and my sign-in and time record with my course supervisor. */
	supervisor: boolean;
	email: string;
	institution: string;
	wish_experiment_id: number | null;
	wish_text: string | null;
	reason: string;
}

/**
 * Checks and tidies the public form: an email address (the sign-in), a public name, and consent to the log. Nothing else
 * is asked for; institution, reason and a named experiment are kept if an older form sends them. `offered`: the ids of
 * experiments the form may name; with exactly one on offer, that is the one applied for.
 */
export function checkApplication(input: Record<string, unknown>, offered: number[]): ApplicationInput {
	if (!truthy(input.consent)) throw new RemoteError('Please tick the box to agree to the log.', 400, 'consent');
	const email = cleanText(input.email, 254)?.toLowerCase() ?? '';
	if (!EMAIL_RE.test(email)) throw new RemoteError('Please enter a valid email address.', 400, 'email');
	const { name, key: nameKey } = checkPublicName(input.public_name ?? input.name);
	const institution = cleanLine(input.institution, 200) ?? '';
	const reason = cleanText(input.reason, 1500) ?? '';
	const raw = input.experiment;
	let wish_experiment_id: number | null = offered.length === 1 ? offered[0] : null;
	if (raw !== undefined && raw !== null && raw !== '' && raw !== 'other') {
		const n = Number(raw);
		if (!Number.isInteger(n) || !offered.includes(n)) throw new RemoteError('Please choose an experiment from the list.', 400, 'experiment');
		wish_experiment_id = n;
	} else if (raw === 'other') wish_experiment_id = null;
	const wish_text = cleanLine(input.experiment_other, 200);
	return { name, nameKey, supervisor: truthy(input.supervisor), email, institution, wish_experiment_id, wish_text, reason };
}

/** A Pi's public address: a lower-case DNS name with at least three labels (it lives under one of our zones). */
export function checkHostname(v: unknown): string {
	const h = String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
	const label = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
	const parts = h.split('.');
	if (h.length > 253 || parts.length < 3 || !parts.every((p) => label.test(p))) throw new RemoteError('Enter the Pi\'s address as a host name, for example remote-glasgow.amybo.org.', 400, 'hostname');
	return h;
}

/**
 * Cloudflare's free (Universal) certificate covers a zone and one level below it: remote-glasgow.amybo.org works,
 * glasgow.remote.amybo.org would not get HTTPS without an advanced certificate. Shown as a warning, not refused.
 */
export function hostnameWarning(h: string): string | null {
	return h.split('.').length > 3 ? `${h} is two levels below the domain: Cloudflare's free certificate does not cover it. Prefer one level, for example ${h.split('.')[0]}-${h.split('.')[1]}.${h.split('.').slice(2).join('.')}.` : null;
}

export function checkDate(v: unknown): string | null {
	if (v === null || v === undefined || v === '') return null;
	const s = String(v).trim();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`)) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) throw new RemoteError('Use a date like 2026-12-18.', 400, 'ends_on');
	return s;
}

/** A Cloudflare Access application id is a UUID. */
export function checkAppId(v: unknown): string | null {
	const s = String(v ?? '').trim().toLowerCase();
	if (!s) return null;
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) throw new RemoteError('The Access application id looks like 1a2b3c4d-…: copy it from the application\'s Overview (Application ID).', 400, 'access_app_id');
	return s;
}

export function checkStatus(v: unknown): ExperimentStatus {
	if (v === 'planned' || v === 'open' || v === 'closed') return v;
	throw new RemoteError('Status is planned, open or closed.', 400, 'status');
}

export const adminEmails = (env: { ADMIN_EMAILS?: string }) =>
	(env.ADMIN_EMAILS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter((x) => EMAIL_RE.test(x));

/** Whether an experiment lets its assigned people in today: open, and not past its last day (UK date). */
export function letsPeopleIn(exp: Pick<ExperimentRow, 'status' | 'ends_on'>, now = new Date()): boolean {
	if (exp.status !== 'open') return false;
	if (!exp.ends_on) return true;
	return ukToday(now) <= exp.ends_on;
}

/**
 * Who the experiment's Access policy should let in: the admins always (so the policy is never empty and the organiser can
 * always look), and the people assigned to it while it lets people in. Sorted, unique, lower case.
 */
export function allowList(exp: Pick<ExperimentRow, 'status' | 'ends_on'>, assigned: string[], admins: string[], now = new Date()): string[] {
	const people = letsPeopleIn(exp, now) ? assigned : [];
	return [...new Set([...admins, ...people].map((e) => e.trim().toLowerCase()).filter(Boolean))].sort();
}

export const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function parseList(json: string | null): string[] | null {
	if (!json) return null;
	try {
		const v = JSON.parse(json);
		return Array.isArray(v) ? v.map(String) : null;
	} catch {
		return null;
	}
}

/**
 * When an application is deleted at the latest, for the admin page: unconfirmed 3 days after applying; for an experiment,
 * when it ends (the day after its last day, or sooner with End experiment); otherwise 180 days after applying.
 */
export function deleteFrom(app: Pick<ApplicationRow, 'status' | 'created_at'>, exp: Pick<ExperimentRow, 'ends_on'> | null, linked = !!exp): string {
	const add = (iso: string, days: number) => new Date(Date.parse(iso) + days * 864e5).toISOString().slice(0, 10);
	if (app.status === 'unconfirmed') return add(app.created_at, UNCONFIRMED_DAYS);
	if (exp?.ends_on) return add(`${exp.ends_on}T00:00:00Z`, 1);
	if (linked) return 'when the experiment ends';
	return add(app.created_at, KEEP_WITHOUT_COURSE_DAYS);
}

/** UK date today, YYYY-MM-DD. */
export const ukToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
