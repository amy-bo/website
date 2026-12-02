// Live lecture polling: the questions themselves, kept in D1 so the presenter can add and edit them from the slides
// with no deploy. A set's questions are seeded once from src/glasgow/sets.ts; after that the database is the truth.
import type { ChoiceQuestion, NumberQuestion, OrderQuestion, Question, QuestionSet, TapQuestion, TapRegion, TextQuestion } from './sets';

export const QUESTION_ID_RE = /^[a-z0-9_-]{1,24}$/;
export const MAX_PROMPT = 200;

/** Histogram bins when none are given: a bar per choice for a few whole-number choices, a bar per factor of ten on a
 *  log scale, otherwise ten equal bars. Every bin holds from ≤ v < to; the last also takes max. */
export function defaultBins(q: Pick<NumberQuestion, 'min' | 'max' | 'step' | 'scale'>): number[] {
	const { min, max, step } = q;
	const r = (n: number) => Number(n.toPrecision(12));
	if (q.scale === 'log') {
		const out = [min];
		for (let e = Math.floor(Math.log10(min)) + 1; 10 ** e < max; e++) out.push(r(10 ** e));
		out.push(max);
		return out;
	}
	const choices = Math.round((max - min) / step) + 1;
	if (Number.isInteger(step) && Number.isInteger(min) && choices <= 12) {
		// 1, 1.5, 2.5, …, max: one bin per whole-number choice.
		const out = [min];
		for (let v = min + step; v <= max - step / 2; v += step) out.push(r(v - step / 2));
		out.push(r(max - step / 2), max);
		return [...new Set(out)].sort((a, b) => a - b);
	}
	return Array.from({ length: 11 }, (_, i) => r(min + ((max - min) * i) / 10));
}

export type Checked = { ok: true; question: Question; order: number | null } | { ok: false; error: string };

/** A question as sent by the presenter, checked strictly. */
export function checkQuestion(id: string, body: any): Checked {
	if (!QUESTION_ID_RE.test(id)) return { ok: false, error: 'The id must be 1 to 24 characters of a–z, 0–9, _ or -.' };
	if (body?.id !== undefined && body.id !== id) return { ok: false, error: 'The id in the body does not match the address.' };
	const prompt = typeof body?.prompt === 'string' ? body.prompt.replace(/\s+/g, ' ').trim() : '';
	if (!prompt) return { ok: false, error: 'Please give the question ("prompt").' };
	if ([...prompt].length > MAX_PROMPT) return { ok: false, error: `Please keep the question to ${MAX_PROMPT} characters.` };
	const order = body?.order === undefined || body?.order === null ? null : Number(body.order);
	if (order !== null && !Number.isInteger(order)) return { ok: false, error: '"order" must be a whole number.' };
	const reaskOf = body?.reaskOf === undefined || body?.reaskOf === null || body?.reaskOf === '' ? null : body.reaskOf;
	if (reaskOf !== null && (typeof reaskOf !== 'string' || !QUESTION_ID_RE.test(reaskOf) || reaskOf === id)) return { ok: false, error: '"reaskOf" must be the id of another question.' };
	const checked = checkBody(id, prompt, body);
	if (!checked.ok) return checked;
	if (reaskOf) checked.question.reaskOf = reaskOf;
	return { ok: true, question: checked.question, order };
}

/** Up to 6 regions get these colours when none is given (the same blue and orange-red as the choice buttons first). */
export const REGION_COLORS = ['#1C64F2', '#E8590C', '#0E9F6E', '#9061F9', '#6B7280', '#C27803'];
const HEX = /^#[0-9a-fA-F]{6}$/;
/** A picture on amybo.org: a path on this site ("/glasgow/…", "/api/glasgow/image/…"), or the same as a full amybo.org address. */
export function checkImage(v: unknown): string | null {
	if (typeof v !== 'string') return null;
	let path = v.trim();
	const full = /^https:\/\/(www\.)?amybo\.org(\/.*)$/.exec(path);
	if (full) path = full[2];
	if (!/^\/(?!\/)[A-Za-z0-9._~\/-]{1,200}$/.test(path) || path.includes('..') || path.includes('//')) return null;
	return path;
}
const tidyText = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '').slice(0, max * 4);

type Body = { ok: true; question: Question } | { ok: false; error: string };
function checkBody(id: string, prompt: string, body: any): Body {
	const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
	if (body?.type === 'number') {
		// A rating scale: "scale": {min, max, labels: [left, right]} (the min and max may also be given as usual),
		// stored as display "scale" with its labels; the step is 1 unless given.
		if (body.scale && typeof body.scale === 'object') {
			const sc = body.scale;
			body = { ...body, min: sc.min ?? body.min, max: sc.max ?? body.max, step: sc.step ?? body.step ?? 1, scale: 'linear', display: 'scale', labels: sc.labels ?? body.labels };
		}
		if (body.display !== undefined && body.display !== 'scale') return { ok: false, error: '"display" must be "scale" (or left out).' };
		const { min, max, step } = body;
		if (!finite(min) || !finite(max) || !finite(step)) return { ok: false, error: 'A number question needs numbers "min", "max" and "step".' };
		if (!(min < max)) return { ok: false, error: '"min" must be less than "max".' };
		if (!(step > 0) || step > max - min) return { ok: false, error: '"step" must be more than 0 and no more than max − min.' };
		if (Math.abs(min) > 1e9 || Math.abs(max) > 1e9 || step < 1e-9) return { ok: false, error: 'Those numbers are out of range.' };
		const scale = body.scale === undefined ? 'linear' : body.scale;
		if (scale !== 'linear' && scale !== 'log') return { ok: false, error: '"scale" must be "linear" or "log".' };
		if (scale === 'log' && !(min > 0)) return { ok: false, error: 'A log scale needs "min" above 0.' };
		const unit = body.unit === undefined || body.unit === null ? '' : body.unit;
		if (typeof unit !== 'string' || [...unit].length > 12) return { ok: false, error: '"unit" must be text of up to 12 characters.' };
		const q: NumberQuestion = { id, type: 'number', prompt, min, max, step, scale, unit, bins: [] };
		q.bins = Array.isArray(body.bins) && body.bins.length >= 2 && body.bins.every(finite) && body.bins[0] === min && body.bins.at(-1) === max
			&& body.bins.every((b: number, i: number) => i === 0 || b > body.bins[i - 1]) ? body.bins : defaultBins(q);
		if (body.display === 'scale') {
			if (scale !== 'linear') return { ok: false, error: 'A rating scale is linear.' };
			const labels = body.labels === undefined || body.labels === null ? ['', ''] : body.labels;
			if (!Array.isArray(labels) || labels.length !== 2 || labels.some((l: unknown) => typeof l !== 'string' || [...l.replace(/\s+/g, ' ').trim()].length > 40))
				return { ok: false, error: '"labels" must be two texts of up to 40 characters: the left and right ends.' };
			q.display = 'scale';
			q.labels = labels.map((l: string) => l.replace(/\s+/g, ' ').trim()) as [string, string];
		}
		return { ok: true, question: q };
	}
	if (body?.type === 'text') {
		const maxLength = body.maxLength === undefined ? 80 : body.maxLength;
		if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > 500) return { ok: false, error: '"maxLength" must be a whole number from 1 to 500.' };
		if (body.multiple !== undefined && typeof body.multiple !== 'boolean') return { ok: false, error: '"multiple" must be true or false.' };
		const q: TextQuestion = { id, type: 'text', prompt, maxLength };
		if (body.multiple) {
			const per = body.maxPerDevice === undefined ? 30 : body.maxPerDevice;
			if (!Number.isInteger(per) || per < 1 || per > 1000) return { ok: false, error: '"maxPerDevice" must be a whole number from 1 to 1000.' };
			q.multiple = true; q.maxPerDevice = per;
		}
		return { ok: true, question: q };
	}
	if (body?.type === 'choice') {
		const options = body.options;
		if (!Array.isArray(options) || options.length < 2 || options.length > 12) return { ok: false, error: 'A choice question needs 2 to 12 "options".' };
		const tidy = options.map((o: unknown) => (typeof o === 'string' ? o.replace(/\s+/g, ' ').trim() : ''));
		if (tidy.some((o: string) => !o || [...o].length > 40)) return { ok: false, error: 'Each option must be text of 1 to 40 characters.' };
		if (new Set(tidy.map((o: string) => o.toLowerCase())).size !== tidy.length) return { ok: false, error: 'The options must all be different.' };
		const q: ChoiceQuestion = { id, type: 'choice', prompt, options: tidy };
		if (body.other !== undefined && body.other !== null && typeof body.other !== 'boolean') return { ok: false, error: '"other" must be true or false.' };
		if (body.other === true) q.other = true;
		// Colours per option: kept only when there is one per option (null for "the default").
		if (body.colors !== undefined && body.colors !== null) {
			if (!Array.isArray(body.colors) || body.colors.some((c: unknown) => c !== null && (typeof c !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(c))))
				return { ok: false, error: '"colors" must be a list of colours like "#1C64F2" (or null), one per option.' };
			if (body.colors.length === tidy.length && body.colors.some((c: unknown) => c !== null)) q.colors = body.colors.map((c: string | null) => (c ? c.toUpperCase() : null));
		}
		return { ok: true, question: q };
	}
	if (body?.type === 'order') {
		const items = body.items;
		if (!Array.isArray(items) || items.length < 3 || items.length > 7) return { ok: false, error: 'An order question needs 3 to 7 "items".' };
		const tidy = items.map((o: unknown) => (typeof o === 'string' ? o.replace(/\s+/g, ' ').trim() : ''));
		if (tidy.some((o: string) => !o || [...o].length > 60)) return { ok: false, error: 'Each item must be text of 1 to 60 characters.' };
		if (new Set(tidy.map((o: string) => o.toLowerCase())).size !== tidy.length) return { ok: false, error: 'The items must all be different.' };
		const q: OrderQuestion = { id, type: 'order', prompt, items: tidy };
		if (body.correct !== undefined && body.correct !== null) {
			// The right order, as item indices or as the items' own words (first = top).
			const c = Array.isArray(body.correct) ? body.correct.map((x: unknown) => (typeof x === 'string' ? tidy.findIndex((t: string) => t.toLowerCase() === x.replace(/\s+/g, ' ').trim().toLowerCase()) : x)) : null;
			if (!c || !isPermutation(c, tidy.length)) return { ok: false, error: '"correct" must list every item once, in the right order (as indices or as the items).' };
			q.correct = c;
		}
		return { ok: true, question: q };
	}
	if (body?.type === 'tap') {
		const image = checkImage(body.image);
		if (!image) return { ok: false, error: '"image" must be a picture on amybo.org: a path such as "/api/glasgow/image/…" or "/glasgow/….png".' };
		const alt = tidyText(body.alt, 200);
		if ([...alt].length > 200) return { ok: false, error: 'Please keep "alt" to 200 characters.' };
		const regions = body.regions;
		if (!Array.isArray(regions) || regions.length < 2 || regions.length > 6) return { ok: false, error: 'A tap question needs 2 to 6 "regions".' };
		const out: TapRegion[] = [];
		const unit = (v: unknown) => finite(v) && (v as number) >= 0 && (v as number) <= 1;
		for (const [i, r] of regions.entries()) {
			const rid = r?.id === undefined ? String.fromCharCode(65 + i) : r.id;
			if (typeof rid !== 'string' || !/^[A-Za-z0-9]{1,3}$/.test(rid)) return { ok: false, error: `Region ${i + 1}: "id" must be 1 to 3 letters or digits (A, B, …).` };
			const label = r?.label === undefined || r?.label === null ? rid : tidyText(r.label, 30);
			if (!label || [...label].length > 30) return { ok: false, error: `Region ${rid}: "label" must be text of 1 to 30 characters.` };
			const color = r?.color === undefined || r?.color === null ? REGION_COLORS[i] : r.color;
			if (typeof color !== 'string' || !HEX.test(color)) return { ok: false, error: `Region ${rid}: "color" must be a colour like "#1C64F2".` };
			const reg: TapRegion = { id: rid, label, color: color.toUpperCase() };
			if (r?.rect !== undefined && r?.points !== undefined) return { ok: false, error: `Region ${rid}: give "rect" or "points", not both.` };
			if (r?.rect !== undefined) {
				const [x, y, w, h] = Array.isArray(r.rect) ? r.rect : [];
				if (!Array.isArray(r.rect) || r.rect.length !== 4 || ![x, y, w, h].every(unit) || !(w > 0 && h > 0) || x + w > 1.000001 || y + h > 1.000001)
					return { ok: false, error: `Region ${rid}: "rect" must be [x, y, width, height] within the picture, each from 0 to 1.` };
				reg.rect = [x, y, w, h];
			} else if (r?.points !== undefined) {
				if (!Array.isArray(r.points) || r.points.length < 3 || r.points.length > 40 || !r.points.every((p: unknown) => Array.isArray(p) && p.length === 2 && p.every(unit)))
					return { ok: false, error: `Region ${rid}: "points" must be 3 to 40 [x, y] pairs, each from 0 to 1.` };
				reg.points = r.points.map((p: number[]) => [p[0], p[1]] as [number, number]);
			} else return { ok: false, error: `Region ${rid}: give its shape, "rect" [x, y, w, h] or "points" [[x, y], …].` };
			out.push(reg);
		}
		if (new Set(out.map((r) => r.id.toUpperCase())).size !== out.length) return { ok: false, error: 'The regions\' ids must all be different.' };
		const q: TapQuestion = { id, type: 'tap', prompt, image, alt, regions: out };
		if (body.correct !== undefined && body.correct !== null) {
			const list = Array.isArray(body.correct) ? body.correct : [body.correct];
			const ids = list.map((x: unknown) => out.find((r) => typeof x === 'string' && r.id.toUpperCase() === x.toUpperCase())?.id);
			if (!list.length || ids.some((x: string | undefined) => !x)) return { ok: false, error: '"correct" must be one or more of the regions\' ids.' };
			q.correct = [...new Set(ids as string[])];
		}
		return { ok: true, question: q };
	}
	return { ok: false, error: '"type" must be "number", "text", "choice", "order" or "tap".' };
}

export const isPermutation = (a: unknown[], n: number) => a.length === n && a.every((x) => Number.isInteger(x) && (x as number) >= 0 && (x as number) < n) && new Set(a).size === n;

/** What /state shows (to the phones): the question without its bins or its correct answer. */
export const publicQuestion = (q: Question) => { const { bins: _b, correct: _c, ...rest } = q as NumberQuestion & { correct?: unknown }; return rest as Omit<Question, 'bins' | 'correct'>; };

/** The seed, for a set that has never had its questions stored. */
export const seedRows = (set: QuestionSet) => set.questions.map((q, i) => ({ id: q.id, order: (i + 1) * 10, def: JSON.stringify(q) }));
