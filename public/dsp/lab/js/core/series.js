// Pure series helpers for the Lab: runs, alignment, normalisation, smoothing, decimation.
// No DOM, no fetch, no clock. All time arguments are seconds unless a name says otherwise.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Metric label and unit for a series key such as 'od90', 'gr' or 'temp'. */
export function metricLabel(key) {
	const od = /^od(\d+(?:\.\d+)?)$/.exec(key);
	if (od) return { label: `OD ${od[1]}°`, unit: 'OD (a.u.)' };
	if (key === 'od') return { label: 'OD', unit: 'OD (a.u.)' };
	if (key === 'gr') return { label: 'Growth rate', unit: 'per hour' };
	if (key === 'temp') return { label: 'Temperature', unit: '°C' };
	return { label: key, unit: '' };
}

function kindOf(key) {
	if (key === 'gr' || key === 'temp') return key;
	return 'od';
}

function toFloat(arr) {
	const out = new Float64Array(arr.length);
	for (let i = 0; i < arr.length; i++) {
		const x = arr[i];
		out[i] = x === null || x === undefined ? NaN : +x;
	}
	return out;
}

function isAscending(t) {
	for (let i = 1; i < t.length; i++) if (t[i] < t[i - 1]) return false;
	return true;
}

function hasFinite(v) {
	for (let i = 0; i < v.length; i++) if (Number.isFinite(v[i])) return true;
	return false;
}

// Builds a Series from raw arrays; sorts by time when the input is not already ascending.
function makeSeries(key, tRaw, vRaw, sharedT) {
	let t = sharedT || toFloat(tRaw);
	let v = toFloat(vRaw);
	if (!hasFinite(v)) return null;
	if (!isAscending(t)) {
		const order = Array.from(t.keys()).sort((p, q) => t[p] - t[q] || p - q);
		t = Float64Array.from(order, (i) => t[i]);
		v = Float64Array.from(order, (i) => v[i]);
	}
	const { label, unit } = metricLabel(key);
	return { key, kind: kindOf(key), label, unit, t, v };
}

/** Builds a Run from a server export JSON; series with no finite value are omitted. */
export function toRun(expJson, { origin = 'amybo' } = {}) {
	const series = {};
	const od = expJson.od || {};
	const odT = od.t ? toFloat(od.t) : null;
	const odAscending = odT && isAscending(odT);
	for (const k of Object.keys(od)) {
		if (k === 't' || !odT) continue;
		const key = `od${k}`;
		const s = makeSeries(key, odT, od[k], odAscending ? odT : null);
		if (s) series[key] = s;
	}
	for (const key of ['gr', 'temp']) {
		const src = expJson[key];
		if (!src || !src.t || !src.v) continue;
		const s = makeSeries(key, src.t, src.v, null);
		if (s) series[key] = s;
	}
	let endS = Number.isFinite(expJson.end) ? expJson.end : NaN;
	if (!Number.isFinite(endS)) {
		endS = 0;
		for (const s of Object.values(series)) endS = Math.max(endS, s.t[s.t.length - 1]);
	}
	const unit = expJson.unit || '';
	const slug = expJson.slug || '';
	return {
		id: `${unit}/${slug}`,
		slug,
		label: expJson.label || expJson.experiment || slug,
		unit,
		blurb: expJson.blurb || '',
		origin,
		simulated: origin === 'example',
		t0Ms: Date.parse(expJson.t0),
		t0What: expJson.t0What || '',
		endS,
		series,
		log: (expJson.log || []).map((e) => ({
			t: e.t, iso: e.iso, cat: e.cat, level: e.level, msg: e.msg, src: e.src, task: e.task,
		})),
		categories: (expJson.categories || []).map((c) => ({ ...c })),
		periods: (expJson.periods || []).map((p) => ({ ...p })),
		sparge: (expJson.sparge || []).map((p) => p.slice()),
		// Electrolysis ON windows [t0, t1, percent] (seconds since t0): readings in them (and just after) are artefacts.
		electrolysis: (expJson.electrolysis || []).filter((w) => Array.isArray(w) && Number.isFinite(w[0]) && Number.isFinite(w[1])).map((w) => [w[0], w[1], w[2]]),
	};
}

/** Seconds after electrolysis switches off before OD readings are trusted again. */
export const EL_SETTLE_S = 60;

/** The windows growth analysis leaves out: each electrolysis ON window plus EL_SETTLE_S after it ([] when none). */
export function artefactMask(run) {
	return run && Array.isArray(run.electrolysis) ? run.electrolysis.map((w) => [w[0], w[1] + EL_SETTLE_S]) : [];
}

/** Series keys present in a run: od keys by ascending angle, then 'gr', 'temp', then anything else. */
export function seriesKeys(run) {
	const keys = Object.keys(run.series);
	const angle = (k) => (k === 'od' ? -1 : parseFloat(k.slice(2)));
	const od = keys.filter((k) => /^od(\d+(\.\d+)?)?$/.test(k)).sort((p, q) => angle(p) - angle(q));
	const rest = keys.filter((k) => !od.includes(k) && k !== 'gr' && k !== 'temp').sort();
	return [...od, ...['gr', 'temp'].filter((k) => keys.includes(k)), ...rest];
}

function lowerBound(t, x) {
	let lo = 0;
	let hi = t.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (t[mid] < x) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Index range [i0, i1) of the ascending times t with a <= t < b (empty when a >= b). */
export function range(t, a, b) {
	const i0 = lowerBound(t, a);
	return [i0, Math.max(i0, lowerBound(t, b))];
}

function medianOfSorted(s) {
	const n = s.length;
	if (n === 0) return NaN;
	return n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function finiteSorted(arr) {
	const f = Float64Array.from(arr.filter ? arr.filter(Number.isFinite) : Array.from(arr).filter(Number.isFinite));
	return f.sort();
}

function median(arr) {
	return medianOfSorted(finiteSorted(arr));
}

// Median spacing of the times, estimated from at most ~512 evenly spread pairs.
function medianStep(t, i0, i1) {
	const n = i1 - i0;
	const samples = [];
	const m = Math.min(512, n - 1);
	for (let k = 0; k < m; k++) {
		const i = i0 + Math.floor((k * (n - 1)) / m);
		const d = t[i + 1] - t[i];
		if (d > 0) samples.push(d);
	}
	samples.sort((p, q) => p - q);
	return samples.length ? medianOfSorted(samples) : 0;
}

/**
 * Min/max per pixel column of [a, b); keeps spikes. A run of missing values is shown as one NaN (so the line breaks)
 * when the gap between the finite points either side exceeds 3x the median step. Returns the raw slice when it has
 * <= 4*px points. Output is in time order.
 */
export function decimate(t, v, a, b, px) {
	const [i0, i1] = range(t, a, b);
	const n = i1 - i0;
	px = Math.max(1, Math.floor(px));
	if (n <= 4 * px) return { t: t.slice(i0, i1), v: v.slice(i0, i1) };
	const gapS = 3 * medianStep(t, i0, i1);
	let cap = 4 * px + 16;
	let ot = new Float64Array(cap);
	let ov = new Float64Array(cap);
	let m = 0;
	const grow = () => {
		cap *= 2;
		const nt = new Float64Array(cap);
		const nv = new Float64Array(cap);
		nt.set(ot);
		nv.set(ov);
		ot = nt;
		ov = nv;
	};
	const emit = (tt, vv) => {
		if (m === cap) grow();
		ot[m] = tt;
		ov[m] = vv;
		m++;
	};
	const scale = px / (b - a);
	let col = -1;
	let minI = -1;
	let maxI = -1;
	let minV = 0;
	let maxV = 0;
	let lastFinite = -1;
	let nanStart = -1;
	const flush = () => {
		if (col < 0) return;
		if (minI === maxI) emit(t[minI], v[minI]);
		else if (minI < maxI) {
			emit(t[minI], v[minI]);
			emit(t[maxI], v[maxI]);
		} else {
			emit(t[maxI], v[maxI]);
			emit(t[minI], v[minI]);
		}
		col = -1;
	};
	for (let i = i0; i < i1; i++) {
		const x = v[i];
		if (x !== x) {
			if (lastFinite >= 0 && nanStart < 0) nanStart = i;
			continue;
		}
		if (nanStart >= 0) {
			if (t[i] - t[lastFinite] > gapS) {
				flush();
				emit(t[nanStart], NaN);
			}
			nanStart = -1;
		}
		lastFinite = i;
		let c = ((t[i] - a) * scale) | 0;
		if (c >= px) c = px - 1;
		if (c !== col) {
			flush();
			col = c;
			minI = maxI = i;
			minV = maxV = x;
		} else if (x < minV) {
			minV = x;
			minI = i;
		} else if (x > maxV) {
			maxV = x;
			maxI = i;
		}
	}
	flush();
	return { t: ot.slice(0, m), v: ov.slice(0, m) };
}

/** Median of the finite values in fixed bins of binS seconds (aligned to multiples of binS); returns bin centres. */
export function binMedian(t, v, binS) {
	if (!(binS > 0)) throw new RangeError('binS must be positive');
	const outT = [];
	const outV = [];
	let bin = null;
	let buf = [];
	const close = () => {
		if (!buf.length) return;
		buf.sort((p, q) => p - q);
		outT.push((bin + 0.5) * binS);
		outV.push(medianOfSorted(buf));
		buf = [];
	};
	for (let i = 0; i < t.length; i++) {
		if (!Number.isFinite(v[i])) continue;
		const k = Math.floor(t[i] / binS);
		if (k !== bin) {
			close();
			bin = k;
		}
		buf.push(v[i]);
	}
	close();
	return { t: Float64Array.from(outT), v: Float64Array.from(outV) };
}

/**
 * Centred rolling median over windowS seconds (t ascending), exact and O(n log n): values are rank-compressed and
 * the window is kept in a Fenwick tree of counts. Missing input points stay NaN; they never fill gaps.
 */
export function smooth(t, v, windowS) {
	const n = v.length;
	const out = new Float64Array(n).fill(NaN);
	if (!(windowS > 0)) {
		out.set(v);
		return out;
	}
	const sorted = finiteSorted(v);
	let m = 0;
	for (let i = 0; i < sorted.length; i++) if (i === 0 || sorted[i] !== sorted[i - 1]) sorted[m++] = sorted[i];
	if (m === 0) return out;
	const rank = new Int32Array(n);
	for (let i = 0; i < n; i++) {
		if (v[i] !== v[i] || !Number.isFinite(v[i])) continue;
		let lo = 0;
		let hi = m - 1;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (sorted[mid] < v[i]) lo = mid + 1;
			else hi = mid;
		}
		rank[i] = lo + 1;
	}
	const tree = new Int32Array(m + 1);
	let top = 1;
	while (top * 2 <= m) top *= 2;
	const select = (k) => {
		let pos = 0;
		for (let pw = top; pw; pw >>= 1) {
			const nxt = pos + pw;
			if (nxt <= m && tree[nxt] < k) {
				pos = nxt;
				k -= tree[nxt];
			}
		}
		return sorted[pos];
	};
	const half = windowS / 2;
	let lo = 0;
	let hi = 0;
	let count = 0;
	for (let i = 0; i < n; i++) {
		const limit = t[i] + half;
		while (hi < n && t[hi] <= limit) {
			const r = rank[hi++];
			if (r) {
				count++;
				for (let j = r; j <= m; j += j & -j) tree[j]++;
			}
		}
		const floor = t[i] - half;
		while (lo < hi && t[lo] < floor) {
			const r = rank[lo++];
			if (r) {
				count--;
				for (let j = r; j <= m; j += j & -j) tree[j]--;
			}
		}
		if (!rank[i]) continue;
		out[i] = count % 2 ? select((count + 1) / 2) : (select(count / 2) + select(count / 2 + 1)) / 2;
	}
	return out;
}

/**
 * Rescales v. 'fold' divides by the baseline median ("× start"), 'delta' subtracts it ("change from start"),
 * 'unit' maps min..max to 0..1 ("0 to 1"). When the mode cannot be computed the values are all NaN and base is null.
 */
export function normalise(t, v, mode, { baselineS = 600 } = {}) {
	const n = v.length;
	if (mode === 'raw') return { v: Float64Array.from(v), base: null, label: '' };
	const nan = (label) => ({ v: new Float64Array(n).fill(NaN), base: null, label });
	if (mode === 'unit') {
		let lo = Infinity;
		let hi = -Infinity;
		for (let i = 0; i < n; i++) {
			if (!Number.isFinite(v[i])) continue;
			if (v[i] < lo) lo = v[i];
			if (v[i] > hi) hi = v[i];
		}
		if (!(hi > lo)) return nan('0 to 1');
		const out = new Float64Array(n);
		for (let i = 0; i < n; i++) out[i] = (v[i] - lo) / (hi - lo);
		return { v: out, base: null, label: '0 to 1' };
	}
	if (mode !== 'fold' && mode !== 'delta') throw new Error(`Unknown normalisation mode: ${mode}`);
	const label = mode === 'fold' ? '× start' : 'change from start';
	let first = -1;
	for (let i = 0; i < n; i++) {
		if (Number.isFinite(v[i])) {
			first = i;
			break;
		}
	}
	if (first < 0) return nan(label);
	const head = [];
	for (let i = first; i < n && t[i] - t[first] <= baselineS; i++) if (Number.isFinite(v[i])) head.push(v[i]);
	const base = median(head);
	if (!Number.isFinite(base) || (mode === 'fold' && base === 0)) return nan(label);
	const out = new Float64Array(n);
	for (let i = 0; i < n; i++) out[i] = mode === 'fold' ? v[i] / base : v[i] - base;
	return { v: out, base, label };
}

/**
 * Time of the first finite point at or above level that is followed by holdS seconds without dropping below it.
 * The caller smooths v first (alignOffsetS uses 5 min); missing points neither break nor extend the hold.
 */
export function firstCrossing(t, v, level, holdS = 300) {
	let start = -1;
	for (let i = 0; i < v.length; i++) {
		const x = v[i];
		if (!Number.isFinite(x)) continue;
		if (x < level) {
			start = -1;
			continue;
		}
		if (start < 0) start = i;
		if (t[i] - t[start] >= holdS) return t[start];
	}
	return null;
}

/**
 * A level every run crosses: the geometric midpoint (arithmetic when a start is not positive) between the highest
 * starting median (first 10 minutes) and the lowest maximum of the 10-minute rolling median (so one spike cannot set it); null when there are no series or the ranges do not overlap.
 */
export function autoMatchLevel(runsSeries) {
	if (!runsSeries || !runsSeries.length) return null;
	let highStart = -Infinity;
	let lowMax = Infinity;
	for (const s of runsSeries) {
		const norm = normalise(s.t, s.v, 'delta');
		if (norm.base === null) return null;
		const calm = smooth(s.t, s.v, 600);
		let max = -Infinity;
		for (let i = 0; i < calm.length; i++) if (calm[i] > max) max = calm[i];
		highStart = Math.max(highStart, norm.base);
		lowMax = Math.min(lowMax, max);
	}
	if (!(lowMax > highStart)) return null;
	return highStart > 0 ? Math.sqrt(highStart * lowMax) : (highStart + lowMax) / 2;
}

/** A run's series by key, or null; own keys only (a metric named 'constructor' or '__proto__' is simply absent). */
export function seriesOf(run, key) {
	return run && run.series && typeof key === 'string' && Object.hasOwn(run.series, key) ? run.series[key] : null;
}

/**
 * Seconds to add to a run's t to get the report x. Match mode needs report.matchLevel (resolve 'auto' with
 * autoMatchLevel first) and returns null when the level is unset or never held; clock mode gives epoch seconds.
 */
export function alignOffsetS(run, runRef, report) {
	const shift = (runRef.shiftH || 0) * 3600;
	if (report.align === 'clock') return run.t0Ms / 1000 + shift;
	if (report.align === 'match') {
		const s = seriesOf(run, report.matchMetric || 'od90');
		if (!s || !Number.isFinite(report.matchLevel)) return null;
		const crossing = firstCrossing(s.t, smooth(s.t, s.v, 300), report.matchLevel, 300);
		return crossing === null ? null : -crossing + shift;
	}
	return shift;
}

function trimmed(x) {
	return String(Math.round(x * 10) / 10);
}

/** Axis label for x: '22.5 h' or '3 d 4 h' for start/match; clock mode takes epoch SECONDS and formats in UTC ('4 Dec 14:32'). */
export function xToLabel(x, align) {
	if (!Number.isFinite(x)) return '';
	if (align === 'clock') {
		const d = new Date(Math.floor(x / 60) * 60000);
		const pad = (k) => String(k).padStart(2, '0');
		return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
	}
	const sign = x < 0 ? '\u2212' : ''; // a real minus sign
	const h = Math.abs(x) / 3600;
	if (h < 48) return `${sign}${trimmed(h)} h`;
	let days = Math.floor(h / 24);
	let rem = Math.round(h - days * 24);
	if (rem === 24) {
		days++;
		rem = 0;
	}
	return `${sign}${days} d ${rem} h`;
}

const isWordChar = (c) => /[\p{L}\p{N}]/u.test(c);
const TRIM_RE = /^[\s\-_·:,.]+|[\s\-_·:,.]+$/gu;
const balanced = (s) => {
	let d = 0;
	for (const c of s) {
		if (c === '(') d++;
		else if (c === ')' && --d < 0) return false;
	}
	return d === 0;
};

/**
 * Short run labels: with two or more names, the shared start and end (cut at word boundaries, never leaving a
 * bracket unmatched) are removed, so 'Yeast control test (leader)' and 'Yeast control test (worker1)' become 'leader'
 * and 'worker1'. A name whose own part would be empty (or that is the only name) is kept whole.
 */
export function shortLabels(names) {
	const list = Array.isArray(names) ? names.map((n) => String(n == null ? '' : n)) : [];
	if (list.length < 2 || new Set(list).size < 2) return list.slice();
	const minLen = Math.min(...list.map((n) => n.length));
	const cutP = (p) => { while (p > 0 && list.some((n) => p < n.length && isWordChar(n[p]) && isWordChar(n[p - 1]))) p--; return p; };
	const cutQ = (q) => { while (q > 0 && list.some((n) => n.length - q > 0 && isWordChar(n[n.length - q - 1]) && isWordChar(n[n.length - q]))) q--; return q; };
	let p = 0;
	while (p < minLen && list.every((n) => n[p] === list[0][p])) p++;
	p = cutP(p);
	let q = 0;
	while (q < minLen - p && list.every((n) => n[n.length - 1 - q] === list[0][list[0].length - 1 - q])) q++;
	q = cutQ(q);
	const kept = () => list.map((n) => n.slice(p, n.length - q));
	while (q > 0 && !kept().every(balanced)) q = cutQ(q - 1);
	while (p > 0 && !kept().every(balanced)) p = cutP(p - 1);
	const parts = kept().map((s) => s.replace(TRIM_RE, '').replace(/^\(([^()]*)\)$/, '$1'));
	if (parts.some((s, i) => parts.indexOf(s) !== i)) return list.slice();
	return parts.map((s, i) => (s ? s : list[i]));
}

/** Cut a long label in the middle: 'Yeast contr…(worker1)'. */
export function midTruncate(s, max = 24) {
	const str = String(s == null ? '' : s);
	if (str.length <= max) return str;
	const keep = max - 1;
	const head = Math.ceil(keep / 2);
	return `${str.slice(0, head)}…${str.slice(str.length - (keep - head))}`;
}

/** Gap threshold for a series: 3 times its median reading step (seconds); Infinity when unknown. */
export function gapThreshold(t) {
	const n = t ? t.length : 0;
	if (n < 3) return Infinity;
	const m = medianStep(t, 0, n);
	return m > 0 ? 3 * m : Infinity;
}

/**
 * Insert a NaN after every time gap longer than gapS so a drawn line breaks there (and only there).
 * Returns { t, v } (the input arrays when nothing was inserted).
 */
export function breakGaps(t, v, gapS) {
	const n = t.length;
	if (!(gapS > 0) || !Number.isFinite(gapS) || n < 2) return { t, v };
	let gaps = 0;
	for (let i = 1; i < n; i++) if (t[i] - t[i - 1] > gapS) gaps++;
	if (!gaps) return { t, v };
	const ot = new Float64Array(n + gaps);
	const ov = new Float64Array(n + gaps);
	let k = 0;
	for (let i = 0; i < n; i++) {
		if (i && t[i] - t[i - 1] > gapS) {
			ot[k] = (t[i - 1] + t[i]) / 2;
			ov[k++] = NaN;
		}
		ot[k] = t[i];
		ov[k++] = v[i];
	}
	return { t: ot, v: ov };
}

/**
 * Y extent for an honest linear OD axis: from zero (or the lowest value when below zero) to the 99.5th percentile of
 * the values plus 10 %, so a lone spike cannot squash the curve. Values above the top are clipped (the chart marks
 * them). Null for no values.
 */
export function honestExtent(vals) {
	const n = vals ? vals.length : 0;
	if (!n) return null;
	const s = Float64Array.from(vals).sort();
	const lo = Math.min(0, n < 50 ? s[0] : s[Math.floor(n * 0.005)]);
	const top = n < 50 ? s[n - 1] : s[Math.min(n - 1, Math.ceil(n * 0.995))];
	let hi = top > 0 ? top * 1.1 : top + Math.abs(top - lo) * 0.1;
	if (!(hi > lo)) hi = lo + (Math.abs(lo) || 1);
	return [lo, hi];
}
