// The time window statistics use, shared by the Numbers block and the chart's growth fit. Pure.

export const SETUP_CATS = ['lab', 'critical'];
export const SETUP_WITHIN_S = 4 * 3600;
export const SETUP_GAP_S = 90 * 60;

const ok = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * Time a run's logged set-up ends: lab or critical entries in its first 4 hours that follow one another within 90 min
 * from the start (a chain); null when the chain ends before the first reading. A lone later note (a "looks cloudy"
 * remark at the end of the lag) is not set-up, so the chain rule keeps it from cutting the baseline.
 */
export function setupEnd(run, series) {
	if (!series || !series.t || !series.t.length) return null;
	const s0 = series.t[0];
	const ts = ((run && run.log) || []).filter((e) => e && SETUP_CATS.includes(e.cat) && ok(e.t) && e.t <= SETUP_WITHIN_S).map((e) => e.t).sort((a, b) => a - b);
	if (!ts.length || ts[0] > s0 + SETUP_GAP_S) return null;
	let last = ts[0];
	for (const t of ts) {
		if (t - last > SETUP_GAP_S) break;
		last = t;
	}
	return last > s0 ? last : null;
}

/**
 * The window in run seconds: { aS, bS, skipS, whole }.
 *   window: 'view' | 'all' | [h0, h1] (hours in the report's aligned x); view: [aS, bS] aligned x when zoomed, else null;
 *   offsetS: the run's alignment offset; setup: true keeps the logged set-up time in.
 * A fixed or zoomed window is used as is; otherwise the whole run, minus its set-up time (unless setup is true).
 */
export function statsWindow(run, series, { window = 'view', view = null, offsetS = 0, setup = false } = {}) {
	const o = ok(offsetS) ? offsetS : 0;
	let aS = -Infinity;
	let bS = Infinity;
	let whole = false;
	if (Array.isArray(window)) {
		aS = window[0] * 3600 - o;
		bS = window[1] * 3600 - o;
	} else if (window === 'view' && view) {
		aS = view[0] - o;
		bS = view[1] - o;
	} else whole = true;
	const skipS = whole ? setupEnd(run, series) : null;
	if (skipS !== null && !setup) aS = skipS;
	return { aS, bS, skipS, whole };
}
