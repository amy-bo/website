// Live polling for lectures (amybo.org/glasgow). One question set per lecture; the presenter's slide chooses which of
// its questions is showing. The questions here are only the seed: on first use they are copied into D1, and from then
// on they are added and edited from the slides (PUT /api/glasgow/questions/<id>), not here. To add a lecture, add a set here and point ACTIVE_SET at it on the day.
// Answers are anonymous (a random device id kept in the phone's browser) and deleted after deleteAfter.

/** reaskOf (any type): this question asks an earlier one again, "before and after"; /results?compare=1 sets the two side by side. */
interface Reask { reaskOf?: string }
/** display "scale": shown on the phone as a rating scale (a row of buttons for a few whole numbers, else a slider), with
 *  labels at its two ends. Stored and answered as an ordinary number question, so its results are number values. */
export interface NumberQuestion extends Reask { id: string; type: 'number'; prompt: string; min: number; max: number; step: number; scale: 'linear' | 'log'; unit: string; bins: number[]; display?: 'scale'; labels?: [string, string] }
/** multiple: each send adds another answer (a word cloud), up to maxPerDevice per phone; otherwise a send replaces the last. */
export interface TextQuestion extends Reask { id: string; type: 'text'; prompt: string; maxLength: number; multiple?: boolean; maxPerDevice?: number }
/** A few labelled choices, one tap each (Yes / No / Don't know); answers are stored as the option's index. */
/** colors: optional, parallel to options, '#rrggbb' or null (null: the page's own colour for Yes / No / Don't know, else plain). */
/** other: the phones also offer "Other…": a student types an option, which is added for everyone to vote on (glasgow_options). */
export interface ChoiceQuestion extends Reask { id: string; type: 'choice'; prompt: string; options: string[]; colors?: (string | null)[]; other?: boolean }
/** Put in order: 3 to 7 items, shown on each phone shuffled; the answer is the item indices, first = top. correct
 *  (optional, presenter-only: never in /state) is the right order, for scoring by Kendall tau distance. */
export interface OrderQuestion extends Reask { id: string; type: 'order'; prompt: string; items: string[]; correct?: number[] }
/** A region of a tap question's picture, in image-relative 0–1 coordinates: rect [x, y, w, h] or points [[x, y], …]. */
export interface TapRegion { id: string; label: string; color: string; rect?: [number, number, number, number]; points?: [number, number][] }
/** Tap the picture: an image on amybo.org and 2 to 6 regions, each also a coloured lettered button (shown at once, before
 *  the image loads). The answer is the region's index. correct (optional, presenter-only) lists the right region ids. */
export interface TapQuestion extends Reask { id: string; type: 'tap'; prompt: string; image: string; alt: string; regions: TapRegion[]; correct?: string[] }
export type Question = NumberQuestion | TextQuestion | ChoiceQuestion | OrderQuestion | TapQuestion;
/** logo: the lecture's own logo, shown right of the AMYBO logo at the same height (a file in public/). */
export interface QuestionSet { id: string; title: string; logo?: { src: string; alt: string }; date: string; deleteAfter: string; pollSeconds: number; questions: Question[] }

export const SETS: QuestionSet[] = [
	{
		id: 'why-2026',
		title: 'Why',
		logo: { src: '/glasgow/altprotein-why.svg', alt: 'altProtein: Why?' },
		date: '2026-11-25',
		// 30 days after the lecture.
		deleteAfter: '2026-12-25T00:00:00Z',
		pollSeconds: 2,
		questions: [
			// Shown first: a live word cloud. As many short answers as each student likes, one at a time.
			{ id: 'q00', type: 'text', prompt: 'What does altProtein mean to you?', maxLength: 40, multiple: true, maxPerDevice: 30 },
			{ id: 'q42', type: 'number', prompt: 'By 2100, how many °C of warming do you expect?', min: 1, max: 5, step: 0.1, scale: 'linear', unit: '°C', bins: [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5] },
			{ id: 'q61', type: 'number', prompt: 'What percentage of the sunlight that lands on grass ends up as steak?', min: 0.0001, max: 100, step: 0.0001, scale: 'log', unit: '%', bins: [0.0001, 0.001, 0.01, 0.1, 1, 10, 100] },
			{ id: 'q93', type: 'text', prompt: 'Which step in this food chain is the weakest?', maxLength: 80 },
			// Choices as numbers: one bin per choice (each from ≤ v < to; the last also takes its top edge).
			{ id: 'q105', type: 'number', prompt: 'What do we grow in the remote reactor? 1 = spirulina, 2 = hydrogen-oxidising bacteria', min: 1, max: 2, step: 1, scale: 'linear', unit: '', bins: [1, 1.5, 2] },
			{ id: 'q106', type: 'number', prompt: "Where does the inoculum come from? 1 = Martin's very old sample, 2 = a new sample Martin takes, 3 = a sample we take and post", min: 1, max: 3, step: 1, scale: 'linear', unit: '', bins: [1, 1.5, 2.5, 3] },
		],
	},
];

export const ACTIVE_SET = 'why-2026';

export const findSet = (id?: string | null) => SETS.find((s) => s.id === (id || ACTIVE_SET));
/** The seeded question, from this file: tests only. The live questions are in D1 (src/glasgow/db.ts, getQuestions). */
export const findQuestion = (set: QuestionSet, q?: string | null) => set.questions.find((x) => x.id === q);
