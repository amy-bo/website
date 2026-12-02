// Live lecture polling: validation, aggregation and the HTTP helpers, kept free of D1 so they can be unit-tested.
import type { ChoiceQuestion, NumberQuestion, OrderQuestion, Question, TapQuestion, TextQuestion } from './sets';

export const CORS = {
	'access-control-allow-origin': '*',
	'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
	'access-control-allow-headers': 'content-type, x-presenter-token',
	'access-control-max-age': '86400',
};
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS };

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
export const fail = (status: number, error: string) => json({ ok: false, error }, status);
export const preflight = () => new Response(null, { status: 204, headers: CORS });

export const DEVICE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** A small, deliberately short word list: anything matching is stored but never shown. The presenter can hide more. */
const BLOCKED = ['fuck', 'shit', 'cunt', 'bitch', 'bastard', 'wank', 'twat', 'dick', 'cock', 'pussy', 'slut', 'whore', 'fag', 'nigg', 'retard', 'rape', 'nazi', 'spastic', 'paki', 'kike', 'tranny', 'arsehole', 'asshole', 'bollock', 'prick', 'piss'];
export function isBlocked(text: string) {
	// Letters only, with common look-alike digits and symbols folded in, so "f.u.c.k" and "sh1t" are caught too.
	const folded = text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
		.replace(/[0@]/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/[4]/g, 'a').replace(/[5$]/g, 's').replace(/7/g, 't')
		.replace(/[^a-z]/g, '');
	return BLOCKED.some((w) => folded.includes(w));
}

export type Checked = { ok: true; num: number | null; text: string | null } | { ok: false; error: string };

/** One answer, checked against its question. Numbers are rounded to the question's step; texts are tidied. */
export function checkAnswer(q: Question, value: unknown): Checked {
	if (q.type === 'number') {
		const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
		if (!Number.isFinite(n)) return { ok: false, error: 'Please give a number.' };
		if (n < q.min || n > q.max) return { ok: false, error: `Please give a number from ${q.min} to ${q.max}.` };
		const decimals = Math.max(0, -Math.floor(Math.log10(q.step) + 1e-9));
		return { ok: true, num: Number(n.toFixed(decimals)), text: null };
	}
	if (q.type === 'choice') {
		const i = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
		if (!Number.isInteger(i) || i < 0 || i >= q.options.length) return { ok: false, error: 'Please choose one of the options.' };
		return { ok: true, num: i, text: null };
	}
	if (q.type === 'order') {
		// The item indices in the student's order, first = top; every item exactly once. Stored as JSON text, "[2,0,1]".
		if (!Array.isArray(value) || value.length !== q.items.length || !value.every((x) => Number.isInteger(x) && x >= 0 && x < q.items.length) || new Set(value).size !== value.length)
			return { ok: false, error: 'Please put every item in order.' };
		return { ok: true, num: null, text: JSON.stringify(value) };
	}
	if (q.type === 'tap') {
		// A region's id ("A") or its index.
		const i = typeof value === 'number' ? value : typeof value === 'string' ? q.regions.findIndex((r) => r.id.toUpperCase() === value.trim().toUpperCase()) : NaN;
		if (!Number.isInteger(i) || i < 0 || i >= q.regions.length) return { ok: false, error: 'Please tap one of the parts of the picture.' };
		return { ok: true, num: i, text: null };
	}
	if (typeof value !== 'string') return { ok: false, error: 'Please type an answer.' };
	const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
	if (!text) return { ok: false, error: 'Please type an answer.' };
	if ([...text].length > q.maxLength) return { ok: false, error: `Please keep it to ${q.maxLength} characters.` };
	return { ok: true, num: null, text };
}

const median = (sorted: number[]) => !sorted.length ? null : sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Totals for a number question: every value (sorted), mean, median, and counts in the question's bins. */
export function numberResults(q: NumberQuestion, values: number[]) {
	const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
	const bins = q.bins.slice(0, -1).map((from, i) => ({ from, to: q.bins[i + 1], n: 0 }));
	for (const v of sorted) {
		// Each bin holds from ≤ v < to; the last also takes its upper edge.
		const b = bins.findIndex((x, i) => v >= x.from && (v < x.to || (i === bins.length - 1 && v <= x.to)));
		if (b >= 0) bins[b].n++;
	}
	const m = median(sorted);
	return { type: 'number' as const, count: sorted.length, mean: sorted.length ? round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : null, median: m === null ? null : round(m), values: sorted, bins };
}

/** Totals for a choice question: how many chose each option, in the options' order. */
export function choiceResults(q: ChoiceQuestion, values: number[]) {
	const counts = q.options.map(() => 0);
	for (const v of values) if (Number.isInteger(v) && v >= 0 && v < counts.length) counts[v]++;
	return { type: 'choice' as const, options: q.options, ...(q.colors ? { colors: q.colors } : {}), counts, count: counts.reduce((a, b) => a + b, 0) };
}

/** Answers grouped for a word cloud: case-insensitive, spaces collapsed; each shown with its first-sent spelling. */
export function wordCounts(rows: { text: string; at: string }[]) {
	const groups = new Map<string, { text: string; n: number; first: string }>();
	for (const r of rows) {
		const text = r.text.replace(/\s+/g, ' ').trim();
		if (!text) continue;
		const key = text.toLocaleLowerCase('en-GB');
		const g = groups.get(key);
		if (!g) groups.set(key, { text, n: 1, first: r.at });
		else { g.n++; if (r.at < g.first) { g.first = r.at; g.text = text; } }
	}
	return [...groups.values()].sort((a, b) => b.n - a.n || a.text.localeCompare(b.text)).map(({ text, n }) => ({ text, n }));
}

/** Longest team name a phone may send. */
export const TEAM_MAX = 30;
/**
 * The team a phone says it is in (optional, chosen by the students). Tidied like an answer; anything that is not a
 * usable name (missing, empty, too long, on the blocked list) is simply no team, so the answer itself is never refused.
 */
export function checkTeam(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const team = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
	if (!team || [...team].length > TEAM_MAX || isBlocked(team)) return null;
	return team;
}

/**
 * rows: every shown answer, newest first. A word-cloud question lists them all; others the latest 30.
 * An answer sent with a team carries it as "team"; one without has no "team" key at all (as before teams existed).
 */
export function textResults(q: TextQuestion, rows: { id: number; text: string; at: string; team?: string | null }[]) {
	const tidy = rows.map(({ team, ...r }) => (team ? { ...r, team } : r));
	return { type: 'text' as const, count: tidy.length, texts: q.multiple ? tidy : tidy.slice(0, 30), words: wordCounts(tidy) };
}

/**
 * Each choice answer on its own, oldest first, for a quiz (the presenter picks the first correct one): its option index
 * and words, its time, and "team" only when it was sent with one. rows: shown answers in any order.
 */
export function choicePicks(q: ChoiceQuestion, rows: { id: number; value_num: number; at: string; team?: string | null }[]) {
	return rows
		.filter((r) => Number.isInteger(r.value_num) && r.value_num >= 0 && r.value_num < q.options.length)
		.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id))
		.map((r) => ({ id: r.id, option: r.value_num, text: q.options[r.value_num], at: r.at, ...(r.team ? { team: r.team } : {}) }));
}

/** An order answer as stored ("[2,0,1]"), or null when it does not fit the question (edited since, say). */
export function parseOrder(q: OrderQuestion, text: string | null | undefined): number[] | null {
	if (typeof text !== 'string') return null;
	let a: unknown;
	try { a = JSON.parse(text); } catch { return null; }
	const n = q.items.length;
	return Array.isArray(a) && a.length === n && a.every((x) => Number.isInteger(x) && x >= 0 && x < n) && new Set(a).size === n ? (a as number[]) : null;
}

/** Kendall tau distance: how many pairs of items two orders put the other way round (0 = the same; n(n−1)/2 = reversed). */
export function kendallDistance(a: number[], b: number[]) {
	const pos = new Map(b.map((item, i) => [item, i]));
	let d = 0;
	for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) if ((pos.get(a[i]) ?? 0) > (pos.get(a[j]) ?? 0)) d++;
	return d;
}

const byTime = (a: { at: string; id: number }, b: { at: string; id: number }) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id);
const withTeam = (team?: string | null) => (team ? { team } : {});

/** Each item's mean rank (1 = top) over the orders given, in the items' order; null with no answers. */
export function meanRanks(n: number, orders: number[][]) {
	const sum = Array<number>(n).fill(0);
	for (const o of orders) o.forEach((item, rank) => { sum[item] += rank + 1; });
	return sum.map((t) => (orders.length ? round(t / orders.length) : null));
}

/**
 * Totals for an order question. answers: each phone's order (oldest first) with its time and team; meanRank per item and
 * ranking (item indices, best mean rank first). With correct (presenter only): each answer's distance from it, and
 * scores, closest first, earliest on ties (scores[0] is the winner).
 */
export function orderResults(q: OrderQuestion, rows: { id: number; text: string; at: string; team?: string | null }[], correct?: number[] | null) {
	const answers = rows.map((r) => ({ id: r.id, order: parseOrder(q, r.text), at: r.at, ...withTeam(r.team) }))
		.filter((r): r is typeof r & { order: number[] } => !!r.order).sort(byTime);
	const meanRank = meanRanks(q.items.length, answers.map((a) => a.order));
	const ranking = q.items.map((_, i) => i).sort((a, b) => (meanRank[a] ?? 0) - (meanRank[b] ?? 0) || a - b);
	const base = { type: 'order' as const, items: q.items, count: answers.length, meanRank, ranking: answers.length ? ranking : [] };
	if (!correct) return { ...base, answers };
	const scored = answers.map((a) => ({ ...a, distance: kendallDistance(a.order, correct) }));
	const scores = [...scored].sort((a, b) => a.distance - b.distance || byTime(a, b));
	return { ...base, answers: scored, correct, maxDistance: (q.items.length * (q.items.length - 1)) / 2, scores, winner: scores[0] ?? null };
}

/**
 * Totals for a tap question, like a choice: counts per region (in the regions' order) and each pick, oldest first. With
 * correct (presenter only): each pick says whether it was right, and winner is the first right one.
 */
export function tapResults(q: TapQuestion, rows: { id: number; value_num: number; at: string; team?: string | null }[], correct?: string[] | null) {
	const counts = q.regions.map(() => 0);
	const picks = rows.filter((r) => Number.isInteger(r.value_num) && r.value_num >= 0 && r.value_num < q.regions.length).sort(byTime)
		.map((r) => ({ id: r.id, option: r.value_num, region: q.regions[r.value_num].id, text: q.regions[r.value_num].label, at: r.at, ...withTeam(r.team),
			...(correct ? { correct: correct.includes(q.regions[r.value_num].id) } : {}) }));
	for (const p of picks) counts[p.option]++;
	const base = { type: 'tap' as const, regions: q.regions.map(({ id, label, color }) => ({ id, label, color })), options: q.regions.map((r) => r.label), colors: q.regions.map((r) => r.color), counts, count: picks.length, picks };
	return correct ? { ...base, correct, winner: picks.find((p) => p.correct) ?? null } : base;
}

/** A presenter token check that takes the same time whatever the guess. */
export function tokenMatches(given: string | null, expected: string | undefined) {
	if (!expected || !given) return false;
	const a = new TextEncoder().encode(given), b = new TextEncoder().encode(expected);
	let diff = a.length ^ b.length;
	for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	return diff === 0;
}

/** A keyed hash of the address, for rate limiting only: never the address itself, and deleted within the hour. */
export async function rateKey(ip: string, secret: string) {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret || 'glasgow'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip)));
	return [...sig.slice(0, 12)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * A frozen poll's restored totals (glasgow_frozen.counts, a JSON list of counts per option): the counts when they fit
 * the question (a choice question, one whole number ≥ 0 per option), otherwise null, so the live answers are used.
 */
export function snapshotCounts(q: Question, counts: string | null | undefined): number[] | null {
	if ((q.type !== 'choice' && q.type !== 'tap') || typeof counts !== 'string') return null;
	let c: unknown;
	try { c = JSON.parse(counts); } catch { return null; }
	if (!Array.isArray(c) || c.length !== (q.type === 'choice' ? q.options.length : q.regions.length) || !c.every((n) => Number.isInteger(n) && n >= 0)) return null;
	return c as number[];
}

// ---- "Other": the audience adds its own options to a choice question ----

/** Longest option a student may add. */
export const OTHER_MAX = 40;
/** Options the audience may add to one question, at most. */
export const OTHER_CAP = 20;
/** A student's own option, tidied (control characters to spaces, spaces collapsed, trimmed); null when not 1 to 40 characters. */
export function tidyOption(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
	return text && [...text].length <= OTHER_MAX ? text : null;
}
/** The key two options are compared by: the tidied text, case folded. */
export const normOption = (text: string) => text.replace(/\s+/g, ' ').trim().toLocaleLowerCase('en-GB');

/** One added option as stored: its words and whether the presenter (or the word filter) hid it. Rows in id order. */
export type AddedOption = { text: string; hidden: number | boolean };
/**
 * A choice question as answered and counted: its own options followed by the audience's (in the order they were added),
 * with other, base (how many are its own) and hidden (indices of hidden added options). A question without "other" is
 * returned as it is.
 */
export type EffectiveChoice = ChoiceQuestion & { base?: number; hidden?: number[] };
export function effectiveChoice(q: ChoiceQuestion, added: AddedOption[]): EffectiveChoice {
	if (!q.other) return q;
	const base = q.options.length;
	const out: ChoiceQuestion & { base: number; hidden: number[] } = { ...q, options: [...q.options, ...added.map((a) => a.text)], base, hidden: added.flatMap((a, i) => (a.hidden ? [base + i] : [])) };
	if (q.colors) out.colors = [...q.colors, ...added.map(() => null)];
	return out;
}

export type OtherDecision = { ok: true; vote: number; text: string } | { ok: true; add: string } | { ok: false; error: string };
/**
 * What {other: text} means for a question whose effective options are given (base and added, hidden too): a vote for
 * the option it matches (case-insensitively), else a new option, unless addedCount has reached the cap.
 */
export function decideOther(options: string[], addedCount: number, value: unknown): OtherDecision {
	const text = tidyOption(value);
	if (!text) return { ok: false, error: `Please type your option in 1 to ${OTHER_MAX} characters.` };
	const key = normOption(text);
	const i = options.findIndex((o) => normOption(o) === key);
	if (i >= 0) return { ok: true, vote: i, text: options[i] };
	if (addedCount >= OTHER_CAP) return { ok: false, error: 'There are enough options now: please vote for one of them.' };
	return { ok: true, add: text };
}
