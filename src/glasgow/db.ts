// Live lecture polling: the D1 side, with its tables (created on first use).
import { CORS, checkAnswer, decideOther, effectiveChoice, normOption, tidyOption, OTHER_CAP, OTHER_MAX, type AddedOption, type Checked as AnswerCheck, type EffectiveChoice, checkTeam, choicePicks, choiceResults, DEVICE_RE, isBlocked, json, fail, meanRanks, numberResults, orderResults, parseOrder, rateKey, snapshotCounts, tapResults, textResults, tokenMatches } from './core';
import { findSet, type Question, type QuestionSet } from './sets';
import { checkQuestion, publicQuestion, seedRows } from './questions';

export interface GlasgowEnv { DB: D1Database; TOKEN_SECRET?: string; GLASGOW_PRESENTER_TOKEN?: string }

/** Answers allowed per address per minute, across all devices behind it (a lecture theatre on one network). */
export const PER_ADDRESS_PER_MINUTE = 120;
/** Answers (including changes) allowed per device per minute. */
export const PER_DEVICE_PER_MINUTE = 30;
/** Shown answers to a text question, at most: enough for any lecture theatre's word cloud. */
const MAX_TEXTS = 2000;
/** Seconds between answers from one phone to a word-cloud question. */
const CLOUD_GAP_SECONDS = 2;

export const now = () => new Date().toISOString();

/**
 * The tables, created on first use (idempotent), so the feature needs no step in the deploy workflow.
 * Privacy: no personal data. A device is a random id the phone's browser makes up; answers are deleted at
 * delete_after (30 days after the lecture) by the cron Worker. glasgow_rate holds a keyed hash of the address,
 * never the address, for rate limiting only, and is cleared after an hour.
 */
const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS glasgow_state (set_id TEXT PRIMARY KEY, current TEXT, changed_at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS glasgow_answers (id INTEGER PRIMARY KEY, set_id TEXT NOT NULL, q TEXT NOT NULL, device TEXT NOT NULL,
		value_num REAL, value_text TEXT, blocked INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL, updated_at TEXT NOT NULL, delete_after TEXT NOT NULL, UNIQUE (set_id, q, device))`,
	`CREATE INDEX IF NOT EXISTS glasgow_answers_q ON glasgow_answers (set_id, q, updated_at)`,
	`CREATE INDEX IF NOT EXISTS glasgow_answers_expiry ON glasgow_answers (delete_after)`,
	`CREATE TABLE IF NOT EXISTS glasgow_rate (key TEXT NOT NULL, minute INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (key, minute))`,
	// Hands up and audience questions (src/glasgow/audience.ts). Every question and every hand going up or down is kept,
	// with its device id and time, until delete_after: a record for the presenter, never shown publicly.
	`CREATE TABLE IF NOT EXISTS glasgow_slide (set_id TEXT PRIMARY KEY, n INTEGER, key TEXT, at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS glasgow_questions (id INTEGER PRIMARY KEY, set_id TEXT NOT NULL, device TEXT NOT NULL, text TEXT NOT NULL,
		at TEXT NOT NULL, slide_n INTEGER, slide_key TEXT, answered_at TEXT, delete_after TEXT NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS glasgow_questions_set ON glasgow_questions (set_id, id)`,
	`CREATE INDEX IF NOT EXISTS glasgow_questions_device ON glasgow_questions (device, at)`,
	`CREATE TABLE IF NOT EXISTS glasgow_hands (set_id TEXT NOT NULL, device TEXT NOT NULL, up INTEGER NOT NULL, since TEXT NOT NULL,
		seen_at TEXT NOT NULL, delete_after TEXT NOT NULL, PRIMARY KEY (set_id, device))`,
	// "Clear" for questions keeps the record: /audience lists only questions after this id.
	`CREATE TABLE IF NOT EXISTS glasgow_clears (set_id TEXT PRIMARY KEY, questions_after INTEGER NOT NULL, at TEXT NOT NULL)`,
	// The questions, editable from the slides; seeded once per set from src/glasgow/sets.ts (glasgow_seeded).
	`CREATE TABLE IF NOT EXISTS glasgow_qdefs (set_id TEXT NOT NULL, id TEXT NOT NULL, ord INTEGER NOT NULL, def TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (set_id, id))`,
	`CREATE TABLE IF NOT EXISTS glasgow_seeded (set_id TEXT PRIMARY KEY, at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS glasgow_hand_events (id INTEGER PRIMARY KEY, set_id TEXT NOT NULL, device TEXT NOT NULL, up INTEGER NOT NULL,
		at TEXT NOT NULL, delete_after TEXT NOT NULL)`,
	// Teams (optional): the team name a phone sent with an answer, kept beside the answer rather than in a new column of
	// glasgow_answers, so it needs no migration. Deleted with the answer, or at delete_after.
	`CREATE TABLE IF NOT EXISTS glasgow_answer_teams (answer_id INTEGER PRIMARY KEY, team TEXT NOT NULL, delete_after TEXT NOT NULL)`,
	// Frozen polls (27 Nov, Martin: "freeze those polls and change clear all so it doesn't wipe frozen polls"): a frozen
	// question takes no answers, cannot be made current, and no clear or delete touches its answers until it is
	// explicitly unfrozen. counts: restored totals (a JSON list per option) that /results shows instead of the answers,
	// for a poll whose answers were wiped before freezing existed (eventsandeye/migrations/0013_glasgow_frozen_polls.sql,
	// which creates this same table). Totals only: no device, nothing personal, so it has no delete_after.
	`CREATE TABLE IF NOT EXISTS glasgow_frozen (set_id TEXT NOT NULL, q TEXT NOT NULL, at TEXT NOT NULL, counts TEXT, PRIMARY KEY (set_id, q))`,
	// Pictures for "tap the picture" questions, uploaded by the presenter (POST /image) and served from amybo.org. The
	// presenter's own slides, nothing about the audience, so they have no delete_after: DELETE /image/<name> removes one.
	// Kept here rather than in the link pages' R2 bucket, whose sweep deletes every object no link page uses.
	// The lecture the phones' header names (29 Nov: the set is the series, its logo said "Why?" for every lecture). Set by
	// the deck when it opens (POST /lecture, presenter). Not personal.
	`CREATE TABLE IF NOT EXISTS glasgow_lecture (set_id TEXT PRIMARY KEY, name TEXT NOT NULL, at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS glasgow_images (name TEXT PRIMARY KEY, type TEXT NOT NULL, bytes BLOB NOT NULL, size INTEGER NOT NULL, at TEXT NOT NULL)`,
	// "Other" (2 Dec): options the audience added to a choice question with "other": true. An added option's index is the
	// question's own options' length plus its rank by id. norm (the tidied text, case folded) is unique per question, so
	// two phones adding the same words at once make one option. device: who added it, never shown. Deleted at delete_after,
	// and with the question's answers by /clear.
	`CREATE TABLE IF NOT EXISTS glasgow_options (id INTEGER PRIMARY KEY, set_id TEXT NOT NULL, q TEXT NOT NULL, text TEXT NOT NULL, norm TEXT NOT NULL,
		device TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL, delete_after TEXT NOT NULL, UNIQUE (set_id, q, norm))`,
	`CREATE INDEX IF NOT EXISTS glasgow_options_expiry ON glasgow_options (delete_after)`,
];
const ready = new WeakMap<D1Database, Promise<unknown>>();
/** Once per Worker instance (per database binding); retried if it failed. */
export function ensureSchema(db: D1Database) {
	let p = ready.get(db);
	if (!p) { p = db.batch(SCHEMA.map((q) => db.prepare(q))).catch((e) => { ready.delete(db); throw e; }); ready.set(db, p); }
	return p;
}

/** The set's frozen questions: id -> restored counts (null: none, the answers count). */
export async function frozenOf(env: GlasgowEnv, setId: string) {
	const rows = (await env.DB.prepare('SELECT q, counts FROM glasgow_frozen WHERE set_id = ?').bind(setId).all<{ q: string; counts: string | null }>()).results;
	return new Map(rows.map((r: { q: string; counts: string | null }) => [r.q, r.counts]));
}
export async function isFrozen(env: GlasgowEnv, setId: string, q: string) {
	return !!(await env.DB.prepare('SELECT 1 AS y FROM glasgow_frozen WHERE set_id = ? AND q = ?').bind(setId, q).first());
}
/** The refusal for anything that would change a frozen poll's answers or definition. */
export const frozenFail = () => fail(409, 'That poll is frozen: its answers are kept. Unfreeze it first (POST /api/glasgow/unfreeze).');

/** The set's questions, in order: seeded from the config the first time, then whatever the presenter has made them. */
const seededIn = new WeakMap<D1Database, Set<string>>();
export async function getQuestions(env: GlasgowEnv, set: QuestionSet): Promise<Question[]> {
	// Checked once per Worker instance, so the phones' polling stays read-only.
	let seededHere = seededIn.get(env.DB);
	if (!seededHere) { seededHere = new Set(); seededIn.set(env.DB, seededHere); }
	if (!seededHere.has(set.id)) {
		const seeded = await env.DB.prepare('SELECT 1 AS y FROM glasgow_seeded WHERE set_id = ?').bind(set.id).first();
		if (!seeded) {
			// One transaction, so nobody sees the set half-seeded; repeating it (two instances at once) changes nothing.
			const t = now();
			await env.DB.batch([
				...seedRows(set).map((r) => env.DB.prepare('INSERT OR IGNORE INTO glasgow_qdefs (set_id, id, ord, def, updated_at) VALUES (?, ?, ?, ?, ?)').bind(set.id, r.id, r.order, r.def, t)),
				env.DB.prepare('INSERT OR IGNORE INTO glasgow_seeded (set_id, at) VALUES (?, ?)').bind(set.id, t),
			]);
		}
		seededHere.add(set.id);
	}
	const rows = (await env.DB.prepare('SELECT def FROM glasgow_qdefs WHERE set_id = ? ORDER BY ord, id').bind(set.id).all<{ def: string }>()).results;
	return rows.map((r: { def: string }) => JSON.parse(r.def) as Question);
}
export async function getQuestion(env: GlasgowEnv, set: QuestionSet, id: unknown) {
	return typeof id === 'string' && id ? (await getQuestions(env, set)).find((q) => q.id === id) : undefined;
}

/** A question's added options ("other"), in id order. */
async function addedOptions(env: GlasgowEnv, setId: string, q: string) {
	return (await env.DB.prepare('SELECT text, hidden FROM glasgow_options WHERE set_id = ? AND q = ? ORDER BY id').bind(setId, q).all<AddedOption>()).results;
}
/** The question as answered and counted: a choice question with "other" gets its added options (core.ts, effectiveChoice). */
export async function withAdded<T extends Question>(env: GlasgowEnv, setId: string, q: T): Promise<T> {
	if (q.type !== 'choice' || !q.other || (q as { base?: number }).base !== undefined) return q;
	return effectiveChoice(q, await addedOptions(env, setId, q.id)) as T;
}

async function current(env: GlasgowEnv, set: QuestionSet) {
	const row = await env.DB.prepare('SELECT current, changed_at FROM glasgow_state WHERE set_id = ?').bind(set.id).first<{ current: string | null; changed_at: string }>();
	return { current: row?.current ?? null, changedAt: row?.changed_at ?? null };
}

export async function getState(env: GlasgowEnv, setId: string | null) {
	await ensureSchema(env.DB);
	const set = findSet(setId);
	if (!set) return fail(404, 'No such question set.');
	const c = await current(env, set);
	const frozen = await frozenOf(env, set.id);
	const lec = await env.DB.prepare('SELECT name FROM glasgow_lecture WHERE set_id = ?').bind(set.id).first<{ name: string }>();
	const questions = await getQuestions(env, set);
	// Added options for every "other" question, in one query (the phones poll this every couple of seconds).
	const added = new Map<string, AddedOption[]>();
	if (questions.some((q) => q.type === 'choice' && q.other)) {
		const rows = (await env.DB.prepare('SELECT q, text, hidden FROM glasgow_options WHERE set_id = ? ORDER BY id').bind(set.id).all<AddedOption & { q: string }>()).results;
		for (const r of rows) { const l = added.get(r.q) ?? []; l.push({ text: r.text, hidden: r.hidden }); added.set(r.q, l); }
	}
	const shown = (q: Question) => publicQuestion(q.type === 'choice' && q.other ? effectiveChoice(q, added.get(q.id) ?? []) : q);
	return json({ set: set.id, title: set.title, lecture: lec?.name ?? null, current: c.current, changedAt: c.changedAt, pollSeconds: set.pollSeconds,
		questions: questions.map((q) => (frozen.has(q.id) ? { ...shown(q), frozen: true } : shown(q))) });
}

/** GET /results?q= (and &compare=1 for a re-ask). With a valid X-Presenter-Token, also the correct answers and scores. */
export async function getResults(env: GlasgowEnv, setId: string | null, qId: string | null, request?: Request) {
	await ensureSchema(env.DB);
	const set = findSet(setId);
	if (!set) return fail(404, 'No such question set.');
	const q = await getQuestion(env, set, qId);
	if (!q) return fail(404, 'No such question.');
	const isPresenter = !!request && tokenMatches(request.headers.get('x-presenter-token'), env.GLASGOW_PRESENTER_TOKEN);
	const frozen = await frozenOf(env, set.id);
	if (request && new URL(request.url).searchParams.get('compare') === '1') return compareResults(env, set, q, frozen, isPresenter);
	return json(await resultsOf(env, set, q, frozen, isPresenter));
}

async function resultsOf(env: GlasgowEnv, set: QuestionSet, q: Question, frozen: Map<string, string | null>, isPresenter: boolean) {
	const base = { set: set.id, q: q.id, updatedAt: now(), ...(frozen.has(q.id) ? { frozen: true } : {}), ...(q.reaskOf ? { reaskOf: q.reaskOf } : {}) };
	// A frozen poll with restored totals shows those, with no individual answers.
	const restored = frozen.has(q.id) ? snapshotCounts(q, frozen.get(q.id)) : null;
	if (restored && q.type === 'choice') return { ...base, ...choiceResults(q, restored.flatMap((n, i) => Array<number>(n).fill(i))), picks: [], restored: true };
	if (restored && q.type === 'tap') return { ...base, ...tapResults(q, []), counts: restored, count: restored.reduce((a, b) => a + b, 0), restored: true };
	if (q.type === 'number' || q.type === 'choice' || q.type === 'tap') {
		const rows = (await env.DB.prepare('SELECT value_num FROM glasgow_answers WHERE set_id = ? AND q = ? AND value_num IS NOT NULL').bind(set.id, q.id).all<{ value_num: number }>()).results;
		const values = rows.map((r: { value_num: number }) => r.value_num);
		if (q.type === 'number') return { ...base, ...numberResults(q, values) };
		// Also each answer with its time and team (additive: "picks"), so a quiz can see which team chose what first.
		const pickRows = (await env.DB.prepare(`SELECT a.id, a.value_num, a.updated_at AS at, t.team FROM glasgow_answers a
			LEFT JOIN glasgow_answer_teams t ON t.answer_id = a.id
			WHERE a.set_id = ? AND a.q = ? AND a.value_num IS NOT NULL AND a.blocked = 0 AND a.hidden = 0 ORDER BY a.updated_at ASC, a.id ASC LIMIT ?`).bind(set.id, q.id, MAX_TEXTS).all<{ id: number; value_num: number; at: string; team: string | null }>()).results;
		if (q.type === 'tap') return { ...base, ...tapResults(q, pickRows, isPresenter ? q.correct ?? null : null) };
		const eq: EffectiveChoice = await withAdded(env, set.id, q);
		const other = eq.base !== undefined ? { other: true, base: eq.base, hidden: eq.hidden ?? [] } : {};
		return { ...base, ...choiceResults(eq, values), ...other, picks: choicePicks(eq, pickRows) };
	}
	if (q.type === 'order') {
		const rows = (await env.DB.prepare(`SELECT a.id, a.value_text AS text, a.updated_at AS at, t.team FROM glasgow_answers a
			LEFT JOIN glasgow_answer_teams t ON t.answer_id = a.id
			WHERE a.set_id = ? AND a.q = ? AND a.value_text IS NOT NULL AND a.blocked = 0 AND a.hidden = 0 ORDER BY a.updated_at ASC, a.id ASC LIMIT ?`).bind(set.id, q.id, MAX_TEXTS).all<{ id: number; text: string; at: string; team: string | null }>()).results;
		return { ...base, ...orderResults(q, rows, isPresenter ? q.correct ?? null : null) };
	}
	const rows = (await env.DB.prepare(`SELECT a.id, a.value_text AS text, a.updated_at AS at, t.team FROM glasgow_answers a
		LEFT JOIN glasgow_answer_teams t ON t.answer_id = a.id
		WHERE a.set_id = ? AND a.q = ? AND a.value_text IS NOT NULL AND a.blocked = 0 AND a.hidden = 0 ORDER BY a.updated_at DESC, a.id DESC LIMIT ?`).bind(set.id, q.id, MAX_TEXTS).all<{ id: number; text: string; at: string; team: string | null }>()).results;
	return { ...base, ...textResults(q, rows) };
}

type Row = { id: number; device: string; value_num: number | null; value_text: string | null; at: string; team: string | null };
/** One shown answer's value, as /results?compare=1 gives it: a number, a text, an order (item indices) or {option, text}. */
function valueOf(q: Question, r: Row): unknown {
	if (q.type === 'number') return r.value_num;
	if (q.type === 'choice') return r.value_num !== null && q.options[r.value_num] !== undefined ? { option: r.value_num, text: q.options[r.value_num] } : null;
	if (q.type === 'tap') return r.value_num !== null && q.regions[r.value_num] ? { option: r.value_num, region: q.regions[r.value_num].id, text: q.regions[r.value_num].label } : null;
	if (q.type === 'order') return parseOrder(q, r.value_text);
	return r.value_text;
}
/** A group's answers in short: how many, and counts, mean and median, or mean rank, by type. */
function aggregate(q: Question, rows: Row[]) {
	if (q.type === 'number') { const r = numberResults(q, rows.map((x) => x.value_num).filter((v): v is number => v !== null)); return { count: r.count, mean: r.mean, median: r.median }; }
	if (q.type === 'choice' || q.type === 'tap') {
		const counts = (q.type === 'choice' ? q.options : q.regions).map(() => 0);
		for (const x of rows) if (x.value_num !== null && x.value_num >= 0 && x.value_num < counts.length) counts[x.value_num]++;
		return { count: counts.reduce((a, b) => a + b, 0), counts };
	}
	if (q.type === 'order') { const orders = rows.map((x) => parseOrder(q, x.value_text)).filter((o): o is number[] => !!o); return { count: orders.length, meanRank: meanRanks(q.items.length, orders) }; }
	return { count: rows.length };
}

/**
 * GET /results?q=<re-ask>&compare=1: the original round and the re-ask side by side ("before" and "after"), with the
 * phones that answered both (whether each changed, from what to what: never which phone) and the totals per team. When
 * the original survives only as restored totals (a frozen poll whose answers were wiped), there are no per-phone answers
 * to match: perPhone and the "before" side of teams are null, and beforeRestored says why.
 */
async function compareResults(env: GlasgowEnv, set: QuestionSet, q: Question, frozen: Map<string, string | null>, isPresenter: boolean) {
	if (!q.reaskOf) return fail(400, 'That question is not a re-ask: create it with "reaskOf": "<original id>".');
	const found = await getQuestion(env, set, q.reaskOf);
	if (!found) return fail(404, `The original question (${q.reaskOf}) is not there any more.`);
	// Both with their added options, so the per-phone values and the moves matrix cover them.
	const orig = await withAdded(env, set.id, found);
	q = await withAdded(env, set.id, q);
	const [before, after] = [await resultsOf(env, set, orig, frozen, isPresenter), await resultsOf(env, set, q, frozen, isPresenter)];
	const beforeRestored = 'restored' in before && before.restored === true;
	const rowsOf = async (id: string) => (await env.DB.prepare(`SELECT a.id, a.device, a.value_num, a.value_text, a.updated_at AS at, t.team FROM glasgow_answers a
		LEFT JOIN glasgow_answer_teams t ON t.answer_id = a.id WHERE a.set_id = ? AND a.q = ? AND a.blocked = 0 AND a.hidden = 0 ORDER BY a.updated_at ASC, a.id ASC LIMIT ?`)
		.bind(set.id, id, MAX_TEXTS).all<Row>()).results;
	const afterRows = await rowsOf(q.id);
	const beforeRows = beforeRestored ? [] : await rowsOf(orig.id);
	const multi = (x: Question) => x.type === 'text' && !!x.multiple;
	let perPhone = null as null | Record<string, unknown>, perPhoneNote: string | undefined;
	if (beforeRestored) perPhoneNote = 'The first round survives only as restored totals, so no phone can be matched across the two rounds.';
	else if (multi(orig) || multi(q)) perPhoneNote = 'A word cloud takes many answers per phone, so phones are not matched across rounds.';
	else {
		const was = new Map(beforeRows.map((r: Row) => [r.device, r]));
		const changes = afterRows.filter((r: Row) => was.has(r.device)).map((r: Row) => {
			const b = was.get(r.device)!, from = valueOf(orig, b), to = valueOf(q, r);
			const team = r.team ?? b.team;
			return { from, to, changed: JSON.stringify(from) !== JSON.stringify(to), ...(team ? { team } : {}) };
		});
		const n = changes.filter((c: { changed: boolean }) => c.changed).length;
		perPhone = { both: changes.length, changed: n, same: changes.length - n, onlyBefore: beforeRows.length - changes.length, onlyAfter: afterRows.length - changes.length, changes };
		if ((orig.type === 'choice' || orig.type === 'tap') && (q.type === 'choice' || q.type === 'tap')) {
			// moves[from][to]: how many phones went from one option to another (the diagonal stayed put).
			const size = (x: Question) => (x.type === 'choice' ? x.options.length : x.type === 'tap' ? x.regions.length : 0);
			const moves = Array.from({ length: size(orig) }, () => Array<number>(size(q)).fill(0));
			for (const c of changes as { from: { option: number } | null; to: { option: number } | null }[]) if (c.from && c.to && moves[c.from.option]) moves[c.from.option][c.to.option]++;
			perPhone.moves = moves;
		}
	}
	const teamsOf = (rows: Row[]) => new Set(rows.map((r) => r.team).filter((t): t is string => !!t));
	const names = [...new Set([...teamsOf(beforeRows), ...teamsOf(afterRows)])].sort((a, b) => a.localeCompare(b));
	const teams = names.map((team) => ({ team, before: beforeRestored ? null : aggregate(orig, beforeRows.filter((r: Row) => r.team === team)), after: aggregate(q, afterRows.filter((r: Row) => r.team === team)) }));
	return json({ set: set.id, q: q.id, reaskOf: orig.id, type: q.type, updatedAt: now(), compare: true, beforeRestored, before, after,
		perPhone, ...(perPhoneNote ? { perPhoneNote } : {}), teams });
}

/** Counts one hit against a key in the current minute; true while under the limit. */
export async function underLimit(env: GlasgowEnv, key: string, limit: number) {
	const minute = Math.floor(Date.now() / 60000);
	const row = await env.DB.prepare('INSERT INTO glasgow_rate (key, minute, n) VALUES (?, ?, 1) ON CONFLICT (key, minute) DO UPDATE SET n = n + 1 RETURNING n').bind(key, minute).first<{ n: number }>();
	return (row?.n ?? 0) <= limit;
}

export async function postAnswer(env: GlasgowEnv, request: Request) {
	await ensureSchema(env.DB);
	let body: any;
	try { body = await request.json(); } catch { return fail(400, 'Expected JSON.'); }
	const set = findSet(typeof body?.set === 'string' ? body.set : null);
	if (!set) return fail(404, 'No such question set.');
	const q = await getQuestion(env, set, body?.q);
	if (!q) return fail(404, 'No such question.');
	const device = typeof body?.device === 'string' ? body.device : '';
	if (!DEVICE_RE.test(device)) return fail(400, 'Missing or malformed device id.');
	// "Other": {other: "<text>"} adds an option (or votes for the one it matches); a plain index may be an added option too.
	const eq = await withAdded(env, set.id, q);
	const otherText = eq.type === 'choice' && eq.other && body?.value !== null && typeof body?.value === 'object' && !Array.isArray(body.value) ? body.value.other : undefined;
	if (otherText !== undefined && !tidyOption(otherText)) return fail(400, `Please type your option in 1 to ${OTHER_MAX} characters.`);
	let checked: AnswerCheck = otherText !== undefined ? { ok: true, num: null, text: null } : checkAnswer(eq, body?.value);
	if (!checked.ok) return fail(400, checked.error);
	if (new Date(set.deleteAfter).getTime() <= Date.now()) return fail(410, 'This lecture has finished.');
	const c = await current(env, set);
	if (c.current !== q.id || (await isFrozen(env, set.id, q.id))) return fail(409, 'That question has closed.');
	const ip = request.headers.get('cf-connecting-ip') || 'unknown';
	const addr = await rateKey(ip, env.TOKEN_SECRET || '');
	if (!(await underLimit(env, 'a:' + addr, PER_ADDRESS_PER_MINUTE)) || !(await underLimit(env, 'd:' + device, PER_DEVICE_PER_MINUTE))) return fail(429, 'Too many answers just now: please wait a minute.');
	let other: { option: string; added: boolean } | null = null;
	if (otherText !== undefined && eq.type === 'choice') {
		const r = await addOther(env, set, eq, device, otherText);
		if (!r.ok) return fail(400, r.error);
		checked = { ok: true, num: r.index, text: null };
		other = { option: r.option, added: r.added };
	}
	const blocked = checked.text !== null && isBlocked(checked.text) ? 1 : 0;
	const team = checkTeam(body?.team);
	const t = now();
	if (q.type === 'text' && q.multiple) {
		// Each send is a new row, stored as "<device>#<time>" (a device id never contains "#"), so the one-per-device
		// rule of the table still holds for every other question. Counted by the range of ids that start "<device>#".
		const mine = await env.DB.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS last FROM glasgow_answers WHERE set_id = ? AND q = ? AND device >= ? AND device < ?')
			.bind(set.id, q.id, device + '#', device + '$').first<{ n: number; last: string | null }>();
		if (mine?.last && Date.now() - Date.parse(mine.last) < CLOUD_GAP_SECONDS * 1000) return fail(429, 'Wait a moment before adding another.');
		if ((mine?.n ?? 0) >= (q.maxPerDevice ?? 30)) return fail(429, "That's the most answers one phone can add.");
		const row = await env.DB.prepare(`INSERT INTO glasgow_answers (set_id, q, device, value_num, value_text, blocked, hidden, created_at, updated_at, delete_after)
			VALUES (?, ?, ?, NULL, ?, ?, 0, ?, ?, ?) RETURNING id`).bind(set.id, q.id, `${device}#${Date.now()}${Math.floor(Math.random() * 1000)}`, checked.text, blocked, t, t, set.deleteAfter).first<{ id: number }>();
		if (row?.id) await setTeam(env, row.id, team, set.deleteAfter);
		return json({ ok: true, q: q.id, value: checked.text, id: row?.id ?? null, ...(team ? { team } : {}) });
	}
	await env.DB.prepare(`INSERT INTO glasgow_answers (set_id, q, device, value_num, value_text, blocked, hidden, created_at, updated_at, delete_after)
		VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
		ON CONFLICT (set_id, q, device) DO UPDATE SET value_num = excluded.value_num, value_text = excluded.value_text, blocked = excluded.blocked, hidden = 0, updated_at = excluded.updated_at`)
		.bind(set.id, q.id, device, checked.num, checked.text, blocked, t, t, set.deleteAfter).run();
	const row = await env.DB.prepare('SELECT id FROM glasgow_answers WHERE set_id = ? AND q = ? AND device = ?').bind(set.id, q.id, device).first<{ id: number }>();
	if (row?.id) await setTeam(env, row.id, team, set.deleteAfter);
	if (other) return json({ ok: true, q: q.id, value: checked.ok ? checked.num : null, option: other.option, added: other.added, id: row?.id ?? null, ...(team ? { team } : {}) });
	return json({ ok: true, q: q.id, value: q.type === 'order' ? JSON.parse(checked.text!) : checked.num ?? checked.text, id: row?.id ?? null, ...(team ? { team } : {}) });
}

/**
 * {other: text} for a choice question with "other": a vote for the option it matches (any case, hidden ones too), else a
 * new added option (hidden at once when the word filter catches it). Two phones adding the same words at once make one
 * option (UNIQUE norm); the cap is checked in the same statement as the insert.
 */
async function addOther(env: GlasgowEnv, set: QuestionSet, eq: Question & { type: 'choice' }, device: string, value: unknown) {
	const base = (eq as { base?: number }).base ?? eq.options.length;
	const d = decideOther(eq.options, eq.options.length - base, value);
	if (!d.ok) return d;
	if ('vote' in d) return { ok: true as const, index: d.vote, option: d.text, added: false };
	const ins = await env.DB.prepare(`INSERT INTO glasgow_options (set_id, q, text, norm, device, hidden, at, delete_after)
		SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM glasgow_options WHERE set_id = ? AND q = ?) < ?
		ON CONFLICT (set_id, q, norm) DO NOTHING`)
		.bind(set.id, eq.id, d.add, normOption(d.add), device, isBlocked(d.add) ? 1 : 0, now(), set.deleteAfter, set.id, eq.id, OTHER_CAP).run();
	// Read back: another phone may have added the same words a moment ago (then this is a vote for it).
	const rows = (await env.DB.prepare('SELECT text, norm FROM glasgow_options WHERE set_id = ? AND q = ? ORDER BY id').bind(set.id, eq.id).all<{ text: string; norm: string }>()).results;
	const i = rows.findIndex((r: { norm: string }) => r.norm === normOption(d.add));
	if (i < 0) return { ok: false as const, error: 'There are enough options now: please vote for one of them.' };
	return { ok: true as const, index: base + i, option: rows[i].text, added: !!ins.meta.changes };
}

/** The answer's team: replaced by the latest send, and removed when an answer is changed from a phone with no team. */
async function setTeam(env: GlasgowEnv, answerId: number, team: string | null, deleteAfter: string) {
	if (team) await env.DB.prepare('INSERT INTO glasgow_answer_teams (answer_id, team, delete_after) VALUES (?, ?, ?) ON CONFLICT (answer_id) DO UPDATE SET team = excluded.team')
		.bind(answerId, team, deleteAfter).run();
	else await env.DB.prepare('DELETE FROM glasgow_answer_teams WHERE answer_id = ?').bind(answerId).run();
}

export function presenter(env: GlasgowEnv, request: Request) {
	if (!env.GLASGOW_PRESENTER_TOKEN) return fail(503, 'The presenter token is not set up on the server.');
	if (!tokenMatches(request.headers.get('x-presenter-token'), env.GLASGOW_PRESENTER_TOKEN)) return fail(401, 'Wrong presenter token.');
	return null;
}

export async function postCurrent(env: GlasgowEnv, request: Request) {
	await ensureSchema(env.DB);
	const denied = presenter(env, request);
	if (denied) return denied;
	let body: any;
	try { body = await request.json(); } catch { return fail(400, 'Expected JSON.'); }
	const set = findSet(typeof body?.set === 'string' ? body.set : null);
	if (!set) return fail(404, 'No such question set.');
	const q = body?.q === null || body?.q === '' ? null : await getQuestion(env, set, body?.q);
	if (q === undefined) return fail(404, 'No such question.');
	if (q && (await isFrozen(env, set.id, q.id))) return fail(409, 'That poll is frozen: it cannot be opened again. Unfreeze it first (POST /api/glasgow/unfreeze).');
	await env.DB.prepare('INSERT INTO glasgow_state (set_id, current, changed_at) VALUES (?, ?, ?) ON CONFLICT (set_id) DO UPDATE SET current = excluded.current, changed_at = excluded.changed_at')
		.bind(set.id, q ? q.id : null, now()).run();
	return json({ ok: true, current: q ? q.id : null });
}

export async function postHide(env: GlasgowEnv, request: Request) {
	await ensureSchema(env.DB);
	const denied = presenter(env, request);
	if (denied) return denied;
	let body: any;
	try { body = await request.json(); } catch { return fail(400, 'Expected JSON.'); }
	const set = findSet(typeof body?.set === 'string' ? body.set : null);
	if (!set) return fail(404, 'No such question set.');
	if (body?.option !== undefined) return hideOption(env, set, body);
	const id = Number(body?.id);
	if (!Number.isInteger(id) || id <= 0) return fail(400, 'Missing answer id.');
	const r = await env.DB.prepare('UPDATE glasgow_answers SET hidden = ? WHERE id = ? AND set_id = ? AND (? IS NULL OR q = ?)')
		.bind(body?.hidden === false ? 0 : 1, id, set.id, body?.q ?? null, body?.q ?? null).run();
	if (!r.meta.changes) return fail(404, 'No such answer.');
	return json({ ok: true });
}

/** POST /hide {q, option: <index>, hidden} (presenter): hide an option the audience added, or show it again. */
async function hideOption(env: GlasgowEnv, set: QuestionSet, body: any) {
	const q = await getQuestion(env, set, body?.q);
	if (!q) return fail(404, 'No such question.');
	const option = Number(body.option);
	const base = q.type === 'choice' ? q.options.length : 0;
	if (q.type !== 'choice' || !Number.isInteger(option) || option < base) return fail(400, 'Only options the audience added can be hidden.');
	const row = await env.DB.prepare('SELECT id FROM glasgow_options WHERE set_id = ? AND q = ? ORDER BY id LIMIT 1 OFFSET ?').bind(set.id, q.id, option - base).first<{ id: number }>();
	if (!row) return fail(404, 'No such option.');
	await env.DB.prepare('UPDATE glasgow_options SET hidden = ? WHERE id = ?').bind(body?.hidden === false ? 0 : 1, row.id).run();
	return json({ ok: true, q: q.id, option, hidden: body?.hidden !== false });
}

/** Retention: answers after their lecture's delete date, and rate-limit counts after an hour. Run by the cron Worker. */
export async function purge(env: { DB: D1Database }) {
	await ensureSchema(env.DB);
	const a = await env.DB.prepare('DELETE FROM glasgow_answers WHERE delete_after <= ?').bind(now()).run();
	const r = await env.DB.prepare('DELETE FROM glasgow_rate WHERE minute < ?').bind(Math.floor(Date.now() / 60000) - 60).run();
	const t = now();
	const audience = await env.DB.batch(['glasgow_questions', 'glasgow_hands', 'glasgow_hand_events', 'glasgow_answer_teams', 'glasgow_options'].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE delete_after <= ?`).bind(t)));
	return { answers: a.meta.changes, rate: r.meta.changes, audience: audience.reduce((n, x) => n + (x.meta.changes ?? 0), 0) };
}

/** PUT /questions/<id> (presenter): create or replace a question. Says how many answers it already has. */
export async function putQuestion(env: GlasgowEnv, request: Request, id: string) {
	const denied = presenter(env, request);
	if (denied) return denied;
	await ensureSchema(env.DB);
	let body: any;
	try { body = await request.json(); } catch { return fail(400, 'Expected JSON.'); }
	const set = findSet(typeof body?.set === 'string' ? body.set : new URL(request.url).searchParams.get('set'));
	if (!set) return fail(404, 'No such question set.');
	const existing = await getQuestions(env, set);
	// A re-ask: {"reaskOf": "<id>"} alone asks the original again as it was; anything else sent (a new prompt, say) wins.
	const orig = typeof body?.reaskOf === 'string' && body.reaskOf ? existing.find((x) => x.id === body.reaskOf) : undefined;
	if (typeof body?.reaskOf === 'string' && body.reaskOf && body.reaskOf !== id && !orig) return fail(404, `No question ${body.reaskOf} to re-ask.`);
	if (orig && body?.type === undefined) { const { id: _i, reaskOf: _r, ...def } = orig; body = { ...def, ...body }; }
	const checked = checkQuestion(id, body);
	if (!checked.ok) return fail(400, checked.error);
	if (orig && orig.type !== checked.question.type) return fail(400, `A re-ask must be the same type as ${orig.id} (${orig.type}).`);
	const was = await env.DB.prepare('SELECT ord, def FROM glasgow_qdefs WHERE set_id = ? AND id = ?').bind(set.id, id).first<{ ord: number; def: string }>();
	// A frozen poll keeps its definition (its totals belong to those options); sending the same one again is harmless.
	if (was && was.def !== JSON.stringify(checked.question) && (await isFrozen(env, set.id, id))) return frozenFail();
	const ord = checked.order ?? was?.ord ?? (existing.length + 1) * 10 + 1000;
	await env.DB.prepare(`INSERT INTO glasgow_qdefs (set_id, id, ord, def, updated_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (set_id, id) DO UPDATE SET ord = excluded.ord, def = excluded.def, updated_at = excluded.updated_at`).bind(set.id, id, ord, JSON.stringify(checked.question), now()).run();
	const answers = (await env.DB.prepare('SELECT COUNT(*) AS n FROM glasgow_answers WHERE set_id = ? AND q = ?').bind(set.id, id).first<{ n: number }>())?.n ?? 0;
	const correct = (checked.question as { correct?: unknown }).correct;
	return json({ ok: true, created: !was, question: publicQuestion(checked.question), ...(correct ? { correct } : {}), order: ord, answers });
}

/** DELETE /questions/<id> (presenter): the question and its answers. Not the one showing. */
export async function deleteQuestion(env: GlasgowEnv, request: Request, id: string) {
	const denied = presenter(env, request);
	if (denied) return denied;
	await ensureSchema(env.DB);
	const set = findSet(new URL(request.url).searchParams.get('set'));
	if (!set) return fail(404, 'No such question set.');
	if (!(await getQuestion(env, set, id))) return fail(404, 'No such question.');
	if ((await current(env, set)).current === id) return fail(409, 'That question is showing: switch to another (or to none) first.');
	if (await isFrozen(env, set.id, id)) return frozenFail();
	const res = await env.DB.batch([
		env.DB.prepare('DELETE FROM glasgow_qdefs WHERE set_id = ? AND id = ?').bind(set.id, id),
		env.DB.prepare('DELETE FROM glasgow_answer_teams WHERE answer_id IN (SELECT id FROM glasgow_answers WHERE set_id = ? AND q = ?)').bind(set.id, id),
		env.DB.prepare('DELETE FROM glasgow_answers WHERE set_id = ? AND q = ?').bind(set.id, id),
		env.DB.prepare('DELETE FROM glasgow_options WHERE set_id = ? AND q = ?').bind(set.id, id),
	]);
	return json({ ok: true, answers: res[2].meta.changes ?? 0 });
}

/**
 * POST /freeze {set, q} (presenter): freeze a poll. It stops taking answers (and is closed if it is showing), cannot be
 * made current, and every clear skips it, until POST /unfreeze. Freezing a frozen poll changes nothing.
 */
export async function postFreeze(env: GlasgowEnv, request: Request) {
	const denied = presenter(env, request);
	if (denied) return denied;
	await ensureSchema(env.DB);
	let body: any;
	try { body = await request.json(); } catch { return fail(400, 'Expected JSON.'); }
	const set = findSet(typeof body?.set === 'string' ? body.set : null);
	if (!set) return fail(404, 'No such question set.');
	const q = await getQuestion(env, set, body?.q);
	if (!q) return fail(404, 'No such question.');
	const t = now();
	const [ins] = await env.DB.batch([
		env.DB.prepare('INSERT INTO glasgow_frozen (set_id, q, at, counts) VALUES (?, ?, ?, NULL) ON CONFLICT (set_id, q) DO NOTHING').bind(set.id, q.id, t),
		env.DB.prepare('UPDATE glasgow_state SET current = NULL, changed_at = ? WHERE set_id = ? AND current = ?').bind(t, set.id, q.id),
	]);
	return json({ ok: true, q: q.id, frozen: true, already: !(ins.meta.changes ?? 0) });
}

/**
 * POST /unfreeze {set, q} (presenter): the only way back. A poll with restored totals also needs
 * "discardRestored": true, since unfreezing it drops those totals for good (its answers were wiped before).
 */
export async function postUnfreeze(env: GlasgowEnv, request: Request) {
	const denied = presenter(env, request);
	if (denied) return denied;
	await ensureSchema(env.DB);
	let body: any;
	try { body = await request.json(); } catch { return fail(400, 'Expected JSON.'); }
	const set = findSet(typeof body?.set === 'string' ? body.set : null);
	if (!set) return fail(404, 'No such question set.');
	const q = typeof body?.q === 'string' ? body.q : '';
	const row = q ? await env.DB.prepare('SELECT counts FROM glasgow_frozen WHERE set_id = ? AND q = ?').bind(set.id, q).first<{ counts: string | null }>() : null;
	if (!row) return fail(404, 'No such frozen poll.');
	if (row.counts !== null && body?.discardRestored !== true) return fail(409, 'This poll shows restored totals, which unfreezing deletes for good: send "discardRestored": true to do it anyway.');
	await env.DB.prepare('DELETE FROM glasgow_frozen WHERE set_id = ? AND q = ?').bind(set.id, q).run();
	return json({ ok: true, q, frozen: false });
}

// ---- pictures for tap questions ----

/** Largest picture the presenter can upload: well under D1's 2 MB per value, and quick enough on a lecture theatre's wifi. */
export const IMAGE_LIMIT = 1_500_000;
/** Pictures kept at most (the presenter deletes old ones with DELETE /image/<name>). */
const IMAGE_MAX_COUNT = 300;
const IMAGE_TYPES: Record<string, { ext: string; magic: (b: Uint8Array) => boolean }> = {
	'image/png': { ext: 'png', magic: (b) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x) },
	'image/jpeg': { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
	'image/gif': { ext: 'gif', magic: (b) => [0x47, 0x49, 0x46, 0x38].every((x, i) => b[i] === x) },
	'image/webp': { ext: 'webp', magic: (b) => [0x52, 0x49, 0x46, 0x46].every((x, i) => b[i] === x) && [0x57, 0x45, 0x42, 0x50].every((x, i) => b[i + 8] === x) },
};
export const IMAGE_NAME_RE = /^[A-Za-z0-9_-]{16,32}\.(png|jpg|gif|webp)$/;

/** The body, or null once it passes limit bytes (a missing or false content-length cannot make it read more). */
async function readLimited(req: Request, limit: number): Promise<Uint8Array | null> {
	if (!req.body) return new Uint8Array();
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) { await reader.cancel(); return null; }
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let o = 0;
	for (const c of chunks) { out.set(c, o); o += c.byteLength; }
	return out;
}

/** POST /image (presenter): the picture itself as the body, Content-Type image/png, jpeg, webp or gif, up to 1.5 MB. */
export async function postImage(env: GlasgowEnv, request: Request) {
	const denied = presenter(env, request);
	if (denied) return denied;
	await ensureSchema(env.DB);
	const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
	const kind = IMAGE_TYPES[type];
	if (!kind) return fail(415, 'Send a PNG, JPEG, WebP or GIF picture, with its Content-Type.');
	const tooLarge = () => fail(413, `That picture is too large (${IMAGE_LIMIT / 1e6} MB at most).`);
	if (Number(request.headers.get('content-length')) > IMAGE_LIMIT) return tooLarge();
	const bytes = await readLimited(request, IMAGE_LIMIT);
	if (!bytes) return tooLarge();
	if (bytes.byteLength < 12 || !kind.magic(bytes)) return fail(415, 'That file is not the kind of picture it says it is.');
	const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM glasgow_images').first<{ n: number }>())?.n ?? 0;
	if (n >= IMAGE_MAX_COUNT) return fail(429, `There are ${IMAGE_MAX_COUNT} pictures already: delete some first.`);
	const id = crypto.getRandomValues(new Uint8Array(15));
	const name = `${btoa(String.fromCharCode(...id)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.${kind.ext}`;
	await env.DB.prepare('INSERT INTO glasgow_images (name, type, bytes, size, at) VALUES (?, ?, ?, ?, ?)').bind(name, type, bytes, bytes.byteLength, now()).run();
	return json({ ok: true, url: `/api/glasgow/image/${name}`, name, type, size: bytes.byteLength });
}

/** GET /image/<name>: a picture, cached for a year (names are random and never reused). */
export async function getImage(env: GlasgowEnv, name: string) {
	if (!IMAGE_NAME_RE.test(name)) return new Response('Not found', { status: 404, headers: CORS });
	await ensureSchema(env.DB);
	const row = await env.DB.prepare('SELECT type, bytes FROM glasgow_images WHERE name = ?').bind(name).first<{ type: string; bytes: ArrayBuffer | Uint8Array | number[] }>();
	if (!row) return new Response('Not found', { status: 404, headers: CORS });
	const bytes = row.bytes instanceof Uint8Array ? row.bytes : new Uint8Array(row.bytes as ArrayBuffer);
	return new Response(bytes, { headers: { 'content-type': row.type, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', ...CORS } });
}

/** DELETE /image/<name> (presenter). */
export async function deleteImage(env: GlasgowEnv, request: Request, name: string) {
	const denied = presenter(env, request);
	if (denied) return denied;
	await ensureSchema(env.DB);
	const r = await env.DB.prepare('DELETE FROM glasgow_images WHERE name = ?').bind(name).run();
	if (!r.meta.changes) return fail(404, 'No such picture.');
	return json({ ok: true });
}

/** Longest lecture name the header shows. */
export const LECTURE_MAX = 40;
/** POST /lecture {set, lecture} (presenter): the lecture the phones' header names ("Ethics"); null or "" goes back to the set's own logo. */
export async function postLecture(env: GlasgowEnv, request: Request) {
	const denied = presenter(env, request);
	if (denied) return denied;
	await ensureSchema(env.DB);
	let body: any;
	try { body = await request.json(); } catch { return fail(400, 'Expected JSON.'); }
	const set = findSet(typeof body?.set === 'string' ? body.set : null);
	if (!set) return fail(404, 'No such question set.');
	const raw = body?.lecture;
	if (raw === null || raw === '') { await env.DB.prepare('DELETE FROM glasgow_lecture WHERE set_id = ?').bind(set.id).run(); return json({ ok: true, lecture: null }); }
	if (typeof raw !== 'string') return fail(400, '"lecture" must be text (or null).');
	const name = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
	if (!name || [...name].length > LECTURE_MAX) return fail(400, `"lecture" must be 1 to ${LECTURE_MAX} characters.`);
	await env.DB.prepare('INSERT INTO glasgow_lecture (set_id, name, at) VALUES (?, ?, ?) ON CONFLICT (set_id) DO UPDATE SET name = excluded.name, at = excluded.at').bind(set.id, name, now()).run();
	return json({ ok: true, lecture: name });
}
