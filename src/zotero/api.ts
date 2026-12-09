// Zotero sync: the Zotero web API (https://www.zotero.org/support/dev/web_api/v3/basics), with its rate-limit rules.
// - Backoff header: finish what is in hand, then make no more requests for that many seconds (kept in zotero_meta).
// - 429 or 503 with Retry-After: stop now and wait that long.
// - A budget of requests per run, so the cron Worker stays inside Cloudflare's subrequest limit; the work left over
//   carries on in the next run.
// The key goes in the Zotero-API-Key header only, never in a URL or a log line.

export const ZOTERO_API = 'https://api.zotero.org';

export class ZoteroHttpError extends Error {
	status: number;
	path: string;
	constructor(status: number, path: string, detail = '') {
		super(`Zotero ${status} on ${path.replace(/\?.*/, '')}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
		this.status = status;
		this.path = path;
	}
}
/** Zotero asked us to wait (429/503 Retry-After): stop this run. */
export class ZoteroPause extends Error {
	untilMs: number;
	constructor(untilMs: number) {
		super(`Zotero asked us to wait until ${new Date(untilMs).toISOString()}`);
		this.untilMs = untilMs;
	}
}
/** This run's request budget is spent: stop, carry on next run. */
export class OutOfBudget extends Error {
	constructor() {
		super('request budget for this run spent');
	}
}

export interface ZResponse<T = unknown> {
	status: number;
	data: T;
	/** Last-Modified-Version: the library's version when it answered. */
	version: number | null;
	total: number | null;
	headers: Headers;
}

/** A write refused before it left, because ZOTERO_DRY_RUN is on. */
export class DryRunRefused extends Error {
	constructor(method: string, path: string) {
		super(`dry run: ${method} ${path.replace(/\?.*/, '')} not sent`);
	}
}

export interface ClientOptions {
	fetch?: typeof fetch;
	/** Refuse every request that is not a GET before it leaves (ZOTERO_DRY_RUN): nothing is written anywhere. */
	dryRun?: boolean;
	/** Most requests this client may make (default: no limit). */
	budget?: number;
	now?: () => number;
}

export class ZoteroClient {
	readonly fetch: typeof fetch;
	used = 0;
	budget: number;
	readonly dryRun: boolean;
	/** Writes refused by the dry run. */
	refused: string[] = [];
	/** Set from a Backoff header: no new work should start before this (epoch ms). */
	backoffUntil = 0;
	private now: () => number;
	constructor(o: ClientOptions = {}) {
		this.fetch = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
		this.budget = o.budget ?? Infinity;
		this.dryRun = !!o.dryRun;
		this.now = o.now ?? Date.now;
	}
	get spent() {
		return this.used >= this.budget || this.backoffUntil > this.now();
	}

	async request<T = unknown>(method: string, path: string, key: string, o: { body?: unknown; headers?: Record<string, string>; okStatuses?: number[] } = {}): Promise<ZResponse<T>> {
		if (this.dryRun && method !== 'GET') {
			const e = new DryRunRefused(method, path);
			this.refused.push(e.message);
			throw e;
		}
		if (this.used >= this.budget) throw new OutOfBudget();
		this.used++;
		const headers: Record<string, string> = { 'Zotero-API-Version': '3', 'Zotero-API-Key': key, ...(o.headers ?? {}) };
		if (o.body !== undefined) headers['content-type'] = 'application/json';
		const res = await this.fetch(`${ZOTERO_API}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
		const backoff = Number(res.headers.get('backoff'));
		if (Number.isFinite(backoff) && backoff > 0) this.backoffUntil = Math.max(this.backoffUntil, this.now() + backoff * 1000);
		if (res.status === 429 || res.status === 503) {
			const after = Number(res.headers.get('retry-after'));
			throw new ZoteroPause(this.now() + (Number.isFinite(after) && after > 0 ? after : 60) * 1000);
		}
		const ok = (o.okStatuses ?? []).includes(res.status) || (res.status >= 200 && res.status < 300) || res.status === 304;
		const text = res.status === 204 || res.status === 304 ? '' : await res.text();
		if (!ok) throw new ZoteroHttpError(res.status, path, text);
		let data: unknown = text;
		if (text && (res.headers.get('content-type') || '').includes('json')) data = JSON.parse(text);
		const v = Number(res.headers.get('last-modified-version'));
		const total = Number(res.headers.get('total-results'));
		return { status: res.status, data: data as T, version: Number.isFinite(v) && res.headers.has('last-modified-version') ? v : null, total: res.headers.has('total-results') && Number.isFinite(total) ? total : null, headers: res.headers };
	}

	get<T = unknown>(path: string, key: string, headers?: Record<string, string>) {
		return this.request<T>('GET', path, key, { headers });
	}

	/**
	 * Every page of a multi-object GET (100 a page). `ifModifiedSince`: answer null at once if nothing in the library has
	 * changed since that version (304), at the cost of one request.
	 */
	async getAll<T = unknown>(path: string, key: string, o: { ifModifiedSince?: number; max?: number } = {}): Promise<{ items: T[]; version: number | null } | null> {
		const items: T[] = [];
		let version: number | null = null;
		const sep = path.includes('?') ? '&' : '?';
		for (let start = 0; ; start += 100) {
			const headers: Record<string, string> = {};
			if (start === 0 && o.ifModifiedSince) headers['If-Modified-Since-Version'] = String(o.ifModifiedSince);
			const r = await this.get<T[]>(`${path}${sep}limit=100&start=${start}`, key, headers);
			if (r.status === 304) return null;
			version ??= r.version;
			const page = Array.isArray(r.data) ? r.data : [];
			items.push(...page);
			if (!page.length || items.length >= (r.total ?? 0) || items.length >= (o.max ?? Infinity)) break;
		}
		return { items, version };
	}
}

/** A Zotero-Write-Token: 32 hex characters, so a retried POST cannot create the same items twice. */
export const writeToken = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
