// Time-axis ticks: a step that fits the width and labels that always read as time (never raw seconds). Pure.
//   start/match: whole hours ('12'), hours and minutes ('12 h 30') or with seconds ('12 h 28 m 30 s'); never '12:30',
//   which reads as a clock. The axis title says 'Hours' or 'Time'. clock: 'HH:MM' or 'HH:MM:SS', with the date
//   on a second line at the first tick and wherever the day changes (UTC).

export const STEPS_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 28800, 43200, 86400, 172800, 345600, 604800, 1209600, 2592000];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MINUS = '\u2212';
const p2 = (k) => String(k).padStart(2, '0');

/** Tick step in seconds for a span shown across widthPx (about one tick per 84 px). */
export function tickStep(spanS, widthPx) {
	const pick = (px) => {
		const want = spanS / Math.max(2, Math.floor(widthPx / px));
		return STEPS_S.find((s) => s >= want) || STEPS_S[STEPS_S.length - 1];
	};
	const s = pick(84);
	return s < 60 ? pick(120) : s; // labels with seconds are wider
}

/** Tick values from min to max at step. */
export function tickValues(min, max, step) {
	const out = [];
	for (let v = Math.ceil(min / step) * step; v <= max && out.length < 60; v += step) out.push(v);
	return out;
}

/** 'h' | 'hm' | 'hms': what the labels at this step show. */
export function tickUnit(step) {
	return step < 60 ? 'hms' : step < 3600 ? 'hm' : 'h';
}

/** The first word of the axis title for a unit. */
export function unitWord(unit) {
	return unit === 'hms' || unit === 'hm' ? 'Time' : 'Hours';
}

/** One tick label. `prev` is the previous tick's value (clock: the date shows when the day changes), null for the first. */
export function tickLabel(v, step, align, prev = null) {
	if (!Number.isFinite(v)) return '';
	if (align === 'clock') {
		const d = new Date(Math.round(v) * 1000);
		const day = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
		if (step >= 86400) return day;
		const time = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}${step < 60 ? ':' + p2(d.getUTCSeconds()) : ''}`;
		const newDay = prev === null || new Date(Math.round(prev) * 1000).getUTCDate() !== d.getUTCDate();
		return newDay ? `${time}\n${day}` : time;
	}
	const sign = v < 0 ? MINUS : '';
	const a = Math.round(Math.abs(v));
	const unit = tickUnit(step);
	if (unit === 'h') return sign + String(Math.round(a / 3600));
	const hh = Math.floor(a / 3600);
	const mm = Math.floor((a - hh * 3600) / 60);
	const ss = a - hh * 3600 - mm * 60;
	return unit === 'hm' ? `${sign}${hh} h ${p2(mm)}` : `${sign}${hh} h ${p2(mm)} m ${p2(ss)} s`;
}

/** Labels for a list of ticks. */
export function tickLabels(values, align) {
	const step = values.length > 1 ? values[1] - values[0] : 3600;
	return values.map((v, i) => tickLabel(v, step, align, i ? values[i - 1] : null));
}
