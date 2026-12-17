// Pure statistics for the Lab: growth metrics, window summaries and comparisons. No DOM, no fetch, no clock.
// Method: research/stats-method.md (section numbers below refer to it). Rule zero: never overclaim.
//
// Pitfalls carried from the method (section 11):
// - Readings within a run follow each other (autocorrelation). Treating 5 s readings or Pioreactor's Kalman
//   growth-rate points as independent makes intervals 5 to 30 times too narrow, so every interval here is corrected
//   for lag-1 autocorrelation (2A) or comes from a moving-block bootstrap (2B).
// - Logging values near zero, or clamping them to a floor, creates fake lag and fake growth: such bins are excluded.
// - No blank means the background is still in the signal: rates are biased low and lag long (flagged, never hidden).
// - The maximum of many window slopes is biased upward on noisy data; the fold-span and R² rules limit this.
// - n = 1 comparisons support "measured differently", never "the treatment caused"; no p-value is given for them.

const LN2 = Math.LN2;
const HOUR = 3600;

// ---------------------------------------------------------------------------------------------------------------
// Distributions (section 7.4)

const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
	-176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];

/** ln Γ(z) by the Lanczos approximation (g = 7, n = 9), with reflection below 0.5. */
export function lnGamma(z) {
	if (z < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * z))) - lnGamma(1 - z);
	z -= 1;
	let x = LANCZOS[0];
	for (let i = 1; i < 9; i++) x += LANCZOS[i] / (z + i);
	const t = z + 7.5;
	return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

function betacf(a, b, x) {
	const FPMIN = 1e-300;
	const qab = a + b, qap = a + 1, qam = a - 1;
	let c = 1;
	let d = 1 - qab * x / qap;
	if (Math.abs(d) < FPMIN) d = FPMIN;
	d = 1 / d;
	let h = d;
	for (let m = 1; m <= 300; m++) {
		const m2 = 2 * m;
		let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
		d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
		c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
		d = 1 / d; h *= d * c;
		aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
		d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
		c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
		d = 1 / d;
		const del = d * c;
		h *= del;
		if (Math.abs(del - 1) < 3e-16) break;
	}
	return h;
}

/** Regularised incomplete beta I_x(a, b). */
export function betaInc(a, b, x) {
	if (!(x > 0)) return 0;
	if (x >= 1) return 1;
	const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
	if (x < (a + 1) / (a + b + 2)) return bt * betacf(a, b, x) / a;
	return 1 - bt * betacf(b, a, 1 - x) / b;
}

/** Two-sided p-value of Student's t with df degrees of freedom (df may be fractional). */
export function tP2(t, df) {
	if (Number.isNaN(t) || !(df > 0)) return NaN;
	if (!Number.isFinite(t)) return 0;
	return betaInc(df / 2, 0.5, df / (df + t * t));
}

/** Cumulative distribution of Student's t. */
export function tCdf(t, df) {
	const p = 0.5 * tP2(Math.abs(t), df);
	return t > 0 ? 1 - p : p;
}

/** Quantile of Student's t: the t with tCdf(t, df) = p (bisection on [0, 1000], 200 steps). */
export function tInv(p, df) {
	if (Number.isNaN(p) || !(df > 0)) return NaN;
	if (p <= 0) return -Infinity;
	if (p >= 1) return Infinity;
	if (p < 0.5) return -tInv(1 - p, df);
	let lo = 0, hi = 1000;
	for (let i = 0; i < 200; i++) {
		const mid = (lo + hi) / 2;
		if (tCdf(mid, df) < p) lo = mid; else hi = mid;
	}
	return (lo + hi) / 2;
}

function gammaP(a, x) {
	if (x <= 0) return 0;
	const lead = -x + a * Math.log(x) - lnGamma(a);
	if (x < a + 1) {
		let ap = a, del = 1 / a, sum = del;
		for (let n = 0; n < 500; n++) {
			ap += 1; del *= x / ap; sum += del;
			if (Math.abs(del) < Math.abs(sum) * 1e-16) break;
		}
		return sum * Math.exp(lead);
	}
	return 1 - gammaQcf(a, x, lead);
}

function gammaQcf(a, x, lead) {
	const FPMIN = 1e-300;
	let b = x + 1 - a, c = 1 / FPMIN, d = 1 / b, h = d;
	for (let i = 1; i < 500; i++) {
		const an = -i * (i - a);
		b += 2;
		d = an * d + b; if (Math.abs(d) < FPMIN) d = FPMIN;
		c = b + an / c; if (Math.abs(c) < FPMIN) c = FPMIN;
		d = 1 / d;
		const del = d * c;
		h *= del;
		if (Math.abs(del - 1) < 1e-16) break;
	}
	return Math.exp(lead) * h;
}

/** Standard normal cumulative distribution (via the incomplete gamma function; accurate in the tails). */
export function normalCdf(z) {
	if (Number.isNaN(z)) return NaN;
	if (z === Infinity) return 1;
	if (z === -Infinity) return 0;
	const x = z * z / 2;
	if (x < 1.5) return z >= 0 ? 0.5 + 0.5 * gammaP(0.5, x) : 0.5 - 0.5 * gammaP(0.5, x);
	const q = gammaQcf(0.5, x, -x + 0.5 * Math.log(x) - lnGamma(0.5));
	return z >= 0 ? 1 - 0.5 * q : 0.5 * q;
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers

function finite(x) { return typeof x === 'number' && Number.isFinite(x); }

function sortedCopy(x, a = 0, b = x.length) {
	return Float64Array.from(x).subarray(a, b).sort();
}

function medianSorted(s, n = s.length) {
	if (n === 0) return NaN;
	const h = n >> 1;
	return n % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
}

/** Median of an array (NaN when empty). */
export function median(x) {
	return medianSorted(sortedCopy(x));
}

/** Median absolute deviation from the median (unscaled). */
export function mad(x) {
	const m = median(x);
	return median(Array.from(x, (v) => Math.abs(v - m)));
}

/** Quantile by linear interpolation, R type 7 (Excel QUARTILE.INC), of an ascending array. */
export function quantile7(sorted, p) {
	const n = sorted.length;
	if (n === 0) return NaN;
	const h = (n - 1) * p, lo = Math.floor(h);
	const hiV = sorted[Math.min(lo + 1, n - 1)];
	return sorted[lo] + (h - lo) * (hiV - sorted[lo]);
}

/** Lag-1 autocorrelation of x (0 when the variance is zero). */
export function lag1(x) {
	const n = x.length;
	if (n < 2) return 0;
	let m = 0;
	for (let i = 0; i < n; i++) m += x[i];
	m /= n;
	let num = 0, den = 0;
	for (let i = 0; i < n; i++) {
		const d = x[i] - m;
		den += d * d;
		if (i < n - 1) num += d * (x[i + 1] - m);
	}
	return den > 0 ? num / den : 0;
}

/** Effective number of independent points under AR(1): n(1 − r)/(1 + r), r clamped to [0, 0.99]. */
export function nEff(n, r) {
	const c = Math.min(Math.max(r, 0), 0.99);
	return n * (1 - c) / (1 + c);
}

/** Moving-block bootstrap block length (Andrews 1991 AR(1) plug-in), clamped to [1, floor(n/3)]. */
export function blockLength(n, r) {
	const c = Math.min(Math.max(r, 0), 0.99);
	const l = Math.ceil(Math.cbrt(1.5 * n) * Math.pow(2 * c / (1 - c * c), 2 / 3));
	return Math.max(1, Math.min(l, Math.floor(n / 3)));
}

/** Seeded 32-bit PRNG (mulberry32) returning uniforms in [0, 1); use it wherever randomness is needed. */
export function mulberry32(seed) {
	let a = seed >>> 0;
	return function rng() {
		a = (a + 0x6D2B79F5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function insertionSort(a, n) {
	for (let i = 1; i < n; i++) {
		const v = a[i];
		let j = i - 1;
		while (j >= 0 && a[j] > v) { a[j + 1] = a[j]; j--; }
		a[j + 1] = v;
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Regression (sections 2 and 2A)

/** Ordinary least squares of y on t (optionally over indices [i0, i1]): { b, a, r2, se, n, mt, my, sxx, resid }. */
export function olsFit(t, y, i0 = 0, i1 = t.length - 1) {
	const n = i1 - i0 + 1;
	let mt = 0, my = 0;
	for (let i = i0; i <= i1; i++) { mt += t[i]; my += y[i]; }
	mt /= n; my /= n;
	let sxx = 0, sxy = 0, syy = 0;
	for (let i = i0; i <= i1; i++) {
		const dt = t[i] - mt, dy = y[i] - my;
		sxx += dt * dt; sxy += dt * dy; syy += dy * dy;
	}
	const b = sxx > 0 ? sxy / sxx : NaN;
	const a = my - b * mt;
	const resid = new Float64Array(n);
	let ssr = 0;
	for (let i = i0; i <= i1; i++) {
		const e = y[i] - (a + b * t[i]);
		resid[i - i0] = e;
		ssr += e * e;
	}
	const r2 = syy > 0 ? 1 - ssr / syy : 0;
	const se = n > 2 && sxx > 0 ? Math.sqrt(ssr / (n - 2) / sxx) : NaN;
	return { b, a, r2, se, n, mt, my, sxx, resid };
}

/**
 * Slope per unit t with the autocorrelation-corrected 95% interval (method 2A):
 * { value, lo, hi, se, seOls, r1, nEff, df, r2, n, fewPoints }.
 */
export function slopeCi(t, y, i0 = 0, i1 = t.length - 1) {
	const f = olsFit(t, y, i0, i1);
	const r1 = Math.min(Math.max(lag1(f.resid), 0), 0.99);
	const ne = f.n * (1 - r1) / (1 + r1);
	const se = f.se * Math.sqrt((1 + r1) / (1 - r1));
	const df = Math.max(ne - 2, 1);
	const tc = tInv(0.975, df);
	return {
		value: f.b, lo: f.b - tc * se, hi: f.b + tc * se, se, seOls: f.se, r1, nEff: ne, df, r2: f.r2, n: f.n,
		fewPoints: ne < 5, fit: f,
	};
}

/**
 * Moving-block bootstrap of the residuals of an OLS slope (method 2B, Künsch 1989); rng is a seeded PRNG.
 * Returns { lo, hi, se, sd, block, slopes } where se = (hi − lo)/(2·1.96).
 */
export function bootstrapSlope(t, y, { B = 2000, rng = mulberry32(1), i0 = 0, i1 = t.length - 1 } = {}) {
	const f = olsFit(t, y, i0, i1);
	const n = f.n;
	const l = blockLength(n, lag1(f.resid));
	const tc = new Float64Array(n), yhat = new Float64Array(n), es = new Float64Array(n);
	for (let i = 0; i < n; i++) { tc[i] = t[i0 + i] - f.mt; yhat[i] = f.a + f.b * t[i0 + i]; }
	const slopes = new Float64Array(B);
	for (let r = 0; r < B; r++) {
		let k = 0;
		while (k < n) {
			const s = Math.floor(rng() * (n - l + 1));
			for (let q = 0; q < l && k < n; q++) es[k++] = f.resid[s + q];
		}
		let m = 0;
		for (let i = 0; i < n; i++) m += es[i];
		m /= n;
		let sxy = 0;
		for (let i = 0; i < n; i++) sxy += tc[i] * (yhat[i] + es[i] - m);
		slopes[r] = sxy / f.sxx;
	}
	const sorted = Float64Array.from(slopes).sort();
	const lo = quantile7(sorted, 0.025), hi = quantile7(sorted, 0.975);
	let mean = 0;
	for (let i = 0; i < B; i++) mean += slopes[i];
	mean /= B;
	let ss = 0;
	for (let i = 0; i < B; i++) ss += (slopes[i] - mean) ** 2;
	return { value: f.b, lo, hi, se: (hi - lo) / (2 * 1.96), sd: Math.sqrt(ss / (B - 1)), block: l, slopes, fit: f };
}

// ---------------------------------------------------------------------------------------------------------------
// Preprocessing (section 1)

/**
 * Hampel spike filter (k readings either side, nsig robust SDs): { x, count, idx }. Windows are truncated at the
 * ends; a floor on the SD stops every point being flagged when the MAD is zero.
 */
export function hampel(x, { k = 6, nsig = 3 } = {}) {
	const n = x.length;
	const out = Float64Array.from(x);
	const idx = [];
	const w = new Float64Array(2 * k + 1), d = new Float64Array(2 * k + 1);
	for (let i = 0; i < n; i++) {
		const a = Math.max(0, i - k), b = Math.min(n - 1, i + k), m = b - a + 1;
		for (let j = 0; j < m; j++) w[j] = x[a + j];
		insertionSort(w, m);
		const med = medianSorted(w, m);
		const dev = Math.abs(x[i] - med);
		const floor = 1e-6 * Math.abs(med) + 1e-12;
		if (dev <= nsig * floor) continue;
		for (let j = 0; j < m; j++) d[j] = Math.abs(w[j] - med);
		insertionSort(d, m);
		if (dev > nsig * Math.max(1.4826 * medianSorted(d, m), floor)) { out[i] = med; idx.push(i); }
	}
	return { x: out, count: idx.length, idx };
}

/** Shortest window (hours) growth() works on: 1 h less a small tolerance. */
export const MIN_SPAN_H = 0.98;

/** Most bins a growth search looks at (a 31-day run at 15 min bins). */
export const MAX_BINS = 3000;

/** Bin width in seconds for a run of spanS seconds: 1 min up to 24 h, 5 min up to 7 days, else 15 min. */
export function binWidthS(spanS) {
	const h = spanS / HOUR;
	return h <= 24 + 1e-9 ? 60 : h <= 168 + 1e-9 ? 300 : 900;
}

// Finite, windowed, ascending copy of the input with a segment id per reading (cuts start new segments).
function prepare(tS, v, aS, bS, cutsS, maskS) {
	if (!tS || !v || typeof tS.length !== 'number' || tS.length !== v.length) return null;
	const lo = finite(aS) ? aS : -Infinity, hi = finite(bS) ? bS : Infinity;
	// Windows to leave out (e.g. electrolysis on, when the OD reads high): sorted, merged, then a binary search per reading.
	const masks = [];
	if (Array.isArray(maskS)) {
		for (const w of maskS.filter((w) => Array.isArray(w) && finite(w[0]) && finite(w[1]) && w[1] > w[0]).sort((p, q) => p[0] - q[0])) {
			const last = masks[masks.length - 1];
			if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
			else masks.push([w[0], w[1]]);
		}
	}
	const masked = (t) => {
		let a = 0, b = masks.length - 1;
		while (a <= b) {
			const m = (a + b) >> 1;
			if (t < masks[m][0]) b = m - 1;
			else if (t > masks[m][1]) a = m + 1;
			else return true;
		}
		return false;
	};
	const keep = [];
	for (let i = 0; i < tS.length; i++) {
		const t = tS[i], x = v[i];
		if (finite(t) && finite(x) && t >= lo && t <= hi && !(masks.length && masked(t))) keep.push(i);
	}
	let sorted = true;
	for (let i = 1; i < keep.length; i++) if (tS[keep[i]] < tS[keep[i - 1]]) { sorted = false; break; }
	if (!sorted) keep.sort((p, q) => tS[p] - tS[q]);
	const n = keep.length;
	const t = new Float64Array(n), x = new Float64Array(n), seg = new Int32Array(n);
	const cuts = Array.isArray(cutsS) ? cutsS.filter(finite).sort((p, q) => p - q) : [];
	let c = 0;
	for (let i = 0; i < n; i++) {
		t[i] = tS[keep[i]]; x[i] = v[keep[i]];
		while (c < cuts.length && cuts[c] <= t[i]) c++;
		seg[i] = c;
	}
	return { t, x, seg };
}

function medianStep(t) {
	const n = t.length;
	if (n < 2) return NaN;
	const d = new Float64Array(n - 1);
	let k = 0;
	for (let i = 1; i < n; i++) { const s = t[i] - t[i - 1]; if (s > 0) d[k++] = s; }
	return k ? medianSorted(d.subarray(0, k).sort(), k) : NaN;
}

// Bin medians centred on t0 + k·w (so the first reading sits at a bin centre); bins never cross a segment cut.
// Bins with fewer than half the expected readings are dropped and counted as gaps (section 1.4). "Expected" is the
// median count of the occupied bins, not w / median step: Pioreactor pauses OD readings around other jobs (duty
// cycles), and the median step would then call most bins sparse.
function binData(t, x, seg, w) {
	const n = t.length, t0 = t[0];
	const ranges = [], ks = [];
	let i = 0;
	while (i < n) {
		const k = Math.floor((t[i] - t0) / w + 0.5), s = seg[i];
		let j = i + 1;
		while (j < n && seg[j] === s && Math.floor((t[j] - t0) / w + 0.5) === k) j++;
		ranges.push(i, j); ks.push(k);
		i = j;
	}
	const nb = ks.length;
	const counts = new Float64Array(nb);
	for (let b = 0; b < nb; b++) counts[b] = ranges[2 * b + 1] - ranges[2 * b];
	const minCount = Math.max(1, 0.5 * medianSorted(Float64Array.from(counts).sort(), nb)) - 1e-9;
	const bt = [], bv = [], bs = [];
	let gapBins = 0, lastK = null, lastSeg = -1;
	for (let b = 0; b < nb; b++) {
		const a = ranges[2 * b], e = ranges[2 * b + 1], k = ks[b], s = seg[a];
		if (counts[b] < minCount) continue;
		if (s === lastSeg && lastK !== null) gapBins += Math.max(0, k - lastK - 1);
		bt.push(t0 + k * w); bv.push(medianSorted(x.slice(a, e).sort(), e - a)); bs.push(s);
		lastK = k; lastSeg = s;
	}
	return { t: Float64Array.from(bt), v: Float64Array.from(bv), seg: Int32Array.from(bs), gapBins };
}

function segmentRanges(seg) {
	const r = [];
	let a = 0;
	for (let i = 1; i <= seg.length; i++) {
		if (i === seg.length || seg[i] !== seg[a]) { r.push([a, i]); a = i; }
	}
	return r;
}

// Centred rolling median with half-width h bins, truncated at segment edges.
function rollMedian(v, h, ranges) {
	const out = new Float64Array(v.length);
	const buf = new Float64Array(2 * h + 1);
	for (const [s0, s1] of ranges) {
		for (let i = s0; i < s1; i++) {
			const a = Math.max(s0, i - h), b = Math.min(s1 - 1, i + h), m = b - a + 1;
			for (let j = 0; j < m; j++) buf[j] = v[a + j];
			if (m > 24) buf.subarray(0, m).sort(); else insertionSort(buf, m);
			out[i] = medianSorted(buf, m);
		}
	}
	return out;
}

// Display smoothing (section 1.7): rolling median over 5 bins then centred mean over 3. Used for rise checks and
// threshold crossings only; µmax regressions use the unsmoothed bins, because smoothing inflates autocorrelation.
// Near segment edges the windows shrink symmetrically, so a straight line (noise-free exponential in ln) is unchanged.
function smoothBins(v, ranges) {
	const m = new Float64Array(v.length), out = new Float64Array(v.length), buf = new Float64Array(5);
	for (const [s0, s1] of ranges) {
		for (let i = s0; i < s1; i++) {
			const h = Math.min(2, i - s0, s1 - 1 - i);
			for (let j = 0; j <= 2 * h; j++) buf[j] = v[i - h + j];
			insertionSort(buf, 2 * h + 1);
			m[i] = buf[h];
		}
		for (let i = s0; i < s1; i++) {
			const h = Math.min(1, i - s0, s1 - 1 - i);
			let s = 0;
			for (let j = i - h; j <= i + h; j++) s += m[j];
			out[i] = s / (2 * h + 1);
		}
	}
	return out;
}

/** Trapezoid area under x over t, skipping any step longer than maxStep (a gap counts as missing, not zero). */
export function trapezoid(t, x, maxStep = Infinity) {
	let s = 0;
	for (let i = 0; i + 1 < t.length; i++) {
		const d = t[i + 1] - t[i];
		if (d > maxStep || !finite(x[i]) || !finite(x[i + 1])) continue;
		s += (x[i] + x[i + 1]) / 2 * d;
	}
	return s;
}

/** First time x reaches level, interpolated in ln x (log = true, for OD) or linearly; null when never reached. */
export function timeToLevel(t, x, level, { log = true } = {}) {
	if (x.length && x[0] >= level) return t[0];
	for (let i = 0; i + 1 < x.length; i++) {
		if (x[i] < level && x[i + 1] >= level) {
			const useLog = log && x[i] > 0 && level > 0;
			const f = useLog
				? (Math.log(level) - Math.log(x[i])) / (Math.log(x[i + 1]) - Math.log(x[i]))
				: (level - x[i]) / (x[i + 1] - x[i]);
			return t[i] + f * (t[i + 1] - t[i]);
		}
	}
	return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Sliding-window µmax (section 2)

const WINDOW = { m: 7, r2: 0.97, wFrac: 0.25 };

// Fold-span window search on log bins: for each start i the smallest j (>= i + m − 1, same segment) whose smoothed
// rise reaches ln F; skipped if wider than 25% of the segment. A window spanning one doubling has signal >= ln 2
// whatever the rate, unlike a fixed-width window on a slow culture.
function searchWindows(tl, yl, ysl, segl, segDur, F) {
	const lnF = Math.log(F), n = tl.length, acc = [];
	let best = null;
	for (let i = 0; i < n; i++) {
		const s = segl[i], wmax = WINDOW.wFrac * segDur.get(s);
		let j = -1;
		for (let k = i + WINDOW.m - 1; k < n && segl[k] === s && tl[k] - tl[i] <= wmax; k++) {
			if (ysl[k] - ysl[i] >= lnF) { j = k; break; }
		}
		if (j < 0) continue;
		const f = olsFit(tl, yl, i, j);
		if (!(f.b > 0) || !(f.r2 >= WINDOW.r2)) continue;
		const w = { i, j, b: f.b, r2: f.r2, c: (tl[i] + tl[j]) / 2 };
		acc.push(w);
		// Equal slopes (to rounding) keep the earliest window.
		if (!best || w.b > best.b * (1 + 1e-9)) best = w;
	}
	return { best, acc };
}

/** Doubling time ln 2/µ in hours with its inverted, asymmetric interval; lo/hi null when µ's lower bound <= 0. */
export function doublingTime(mu) {
	if (!mu || !(mu.value > 0)) return null;
	return {
		value: LN2 / mu.value,
		lo: mu.hi > 0 ? LN2 / mu.hi : null,
		hi: mu.lo > 0 ? LN2 / mu.lo : null,
	};
}

function emptyGrowth(notes, extra = {}) {
	return {
		verdict: 'insufficient', mu: null, doubling: null, lag: { value: null, reason: 'too_little_data' },
		max: { value: null, tS: null, raw: null }, min: { value: null, tS: null }, level: null,
		change: { delta: null, fold: null, pct: null, start: null, end: null },
		auc: null, fit: null, fitRefused: null, n: 0, binS: null, notes,
		nRaw: 0, spikes: { count: 0, pct: 0 }, belowDetection: 0, gapBins: 0, segments: 0,
		baseline: null, foldMax: null, endRatio: null, decline: null, trend: null, timeTo2x: null,
		plateau: null, lowerBound: true, precision: 'within-run', pioreactor: null, tStartS: null, ...extra,
	};
}

/**
 * Growth metrics of one OD series (sections 1 to 6). Never throws: bad or short data gives verdict 'insufficient'.
 * opts: { blank: number | { value, sd }, aS, bS, cutsS, fit, bootstrap, rng, B, binS, hampel, gr: { tS, v } }.
 */
export function growth(tS, v, opts = {}) {
	const notes = [];
	const p = prepare(tS, v, opts.aS, opts.bS, opts.cutsS, opts.maskS);
	if (!p) { notes.push('bad_input'); return emptyGrowth(notes); }
	const nRaw = p.t.length;
	if (nRaw < 2) { notes.push('too_little_data'); return emptyGrowth(notes, { nRaw }); }

	// 1.3 Hampel on the raw readings, per segment (no window spans a dosing cut).
	let x = p.x, spikeCount = 0;
	if (opts.hampel !== false) {
		x = new Float64Array(nRaw);
		for (const [s0, s1] of segmentRanges(p.seg)) {
			const h = hampel(p.x.subarray(s0, s1));
			x.set(h.x, s0);
			spikeCount += h.count;
		}
	}
	const spikes = { count: spikeCount, pct: 100 * spikeCount / nRaw };
	let rawMax = -Infinity;
	for (let i = 0; i < nRaw; i++) if (p.x[i] > rawMax) rawMax = p.x[i];
	if (spikes.pct > 5) notes.push('spiky');

	// 1.4 Binning.
	const dtMed = medianStep(p.t);
	const spanS = p.t[nRaw - 1] - p.t[0];
	// Very long runs are re-binned wider so that at most MAX_BINS bins are searched (keeps the window search fast).
	const w = finite(opts.binS) && opts.binS > 0 ? opts.binS : Math.max(binWidthS(spanS), finite(dtMed) ? dtMed : 0, Math.ceil(spanS / MAX_BINS / 60) * 60);
	const bins = binData(p.t, x, p.seg, w);
	const nb = bins.t.length;
	const base = { nRaw, spikes, binS: w, n: nb, gapBins: bins.gapBins, tStartS: p.t[0] };
	if (bins.gapBins > 0) notes.push('gaps');
	const tH = new Float64Array(nb);
	for (let i = 0; i < nb; i++) tH[i] = (bins.t[i] - p.t[0]) / HOUR;
	// 1.8 Minimum data: 30 bins spanning at least 1 h.
	// Coverage counts each bin's full width, with a small tolerance, so a window of exactly 1 h qualifies.
	if (nb < 30 || tH[nb - 1] - tH[0] + w / HOUR < MIN_SPAN_H) { notes.push('too_little_data'); return emptyGrowth(notes, base); }
	const ranges = segmentRanges(bins.seg);
	const wH = w / HOUR;

	// 1.5 Blank. Without one nothing is subtracted and rates are a lower bound: d ln(N + b)/dt = µ·N/(N + b).
	const blank = finite(opts.blank) ? { value: opts.blank, sd: null }
		: opts.blank && finite(opts.blank.value) ? { value: opts.blank.value, sd: finite(opts.blank.sd) ? opts.blank.sd : null }
			: null;
	const lowerBound = !blank;
	if (lowerBound) notes.push('no_blank');
	const xb = new Float64Array(nb);
	for (let i = 0; i < nb; i++) xb[i] = blank ? bins.v[i] - blank.value : bins.v[i];

	// Baseline: first 30 min of bins (at least 3) of the first segment.
	const baseIdx = (s0, s1) => {
		const idx = [];
		for (let i = s0; i < s1 && tH[i] - tH[s0] <= 0.5 + 1e-9; i++) idx.push(i);
		for (let i = s0 + idx.length; idx.length < 3 && i < s1; i++) idx.push(i);
		return idx;
	};
	const b0 = baseIdx(ranges[0][0], ranges[0][1]);
	const baseVals = b0.map((i) => xb[i]);
	const xBase = median(baseVals);
	const sBase = 1.4826 * mad(baseVals);

	// 1.6 Detection floor. Bins at or below it are excluded from every log calculation, never clamped: a clamp makes
	// a fake flat lag followed by fake growth.
	let xMax = -Infinity;
	for (let i = 0; i < nb; i++) if (xb[i] > xMax) xMax = xb[i];
	const sdBlank = blank && blank.sd !== null ? blank.sd : sBase;
	const xMin = Math.max(3 * sdBlank, 0.001 * xMax);
	const li = [];
	for (let i = 0; i < nb; i++) if (xb[i] > xMin && xb[i] > 0) li.push(i);
	const belowDetection = nb - li.length;
	if (belowDetection > 0) notes.push('below_detection');
	const nl = li.length;
	const tl = new Float64Array(nl), yl = new Float64Array(nl), segl = new Int32Array(nl);
	for (let k = 0; k < nl; k++) { tl[k] = tH[li[k]]; yl[k] = Math.log(xb[li[k]]); segl[k] = bins.seg[li[k]]; }
	const lranges = segmentRanges(segl);
	const ysl = smoothBins(yl, lranges);
	const segDur = new Map(ranges.map(([s0, s1]) => [bins.seg[s0], tH[s1 - 1] - tH[s0]]));

	// Section 4 and 6 quantities on 1 h rolling medians of the (unsmoothed) bins.
	const hRoll = Math.max(0, Math.round(0.5 / wH));
	const rm = rollMedian(xb, hRoll, ranges);
	let iMax = 0, iMin = 0;
	for (let i = 1; i < nb; i++) { if (rm[i] > rm[iMax]) iMax = i; if (rm[i] < rm[iMin]) iMin = i; }
	const xRef = Math.max(xBase, xMin);
	if (!(xBase > xMin)) notes.push('baseline_below_detection');
	const FC = rm[iMax] / xRef;
	const endRatio = rm[nb - 1] / xRef;
	const riseOK = rm[iMax] - xBase > 5 * sBase;

	// 2. µmax: F = 2, else F = 1.5 ("short exponential phase"). Segments need 30 log bins over 1 h.
	const okSeg = new Set();
	for (const [s0, s1] of lranges) if (s1 - s0 >= 30 && tl[s1 - 1] - tl[s0] >= 1) okSeg.add(segl[s0]);
	const segOk = new Int32Array(nl);
	for (let k = 0; k < nl; k++) segOk[k] = okSeg.has(segl[k]) ? segl[k] : -1 - k;
	let search = searchWindows(tl, yl, ysl, segOk, segDur, 2);
	let fold = 2;
	if (!search.best) { search = searchWindows(tl, yl, ysl, segOk, segDur, 1.5); fold = 1.5; }
	const best = search.best;
	let ci = null;
	if (best) {
		if (opts.bootstrap) {
			const bs = bootstrapSlope(tl, yl, { B: opts.B || 2000, rng: opts.rng || mulberry32(1), i0: best.i, i1: best.j });
			ci = { value: bs.value, lo: bs.lo, hi: bs.hi, se: bs.se, r1: lag1(bs.fit.resid), nEff: nEff(bs.fit.n, lag1(bs.fit.resid)),
				df: null, n: bs.fit.n, r2: bs.fit.r2, fewPoints: false, method: 'bootstrap', block: bs.block, fit: bs.fit };
			ci.fewPoints = ci.nEff < 5;
		} else {
			ci = { ...slopeCi(tl, yl, best.i, best.j), method: 'autocorrelation' };
		}
	}
	const G2 = !!best, G3 = !!ci && ci.lo > 0;

	// 6. Verdict.
	let verdict;
	if (FC >= 1.5 && riseOK && G2 && G3) verdict = 'growth';
	else if ((FC >= 1.1 && FC < 1.5 && riseOK) || (FC >= 1.5 && !(G2 && G3))) verdict = 'unclear';
	else verdict = 'none';

	// Whole-run ln-slope with its 2A interval (reported with any decline; never a µ from a declining run).
	let trend = null;
	if (nl >= 3) {
		const s = slopeCi(tl, yl);
		trend = { value: s.value, lo: s.lo, hi: s.hi, se: s.se, nEff: s.nEff, pctPerH: (Math.exp(s.value) - 1) * 100 };
	}
	let decline = null;
	if (endRatio <= 0.9) {
		decline = { pct: (1 - endRatio) * 100, overH: tH[nb - 1] - tH[0], slope: trend };
		if (verdict === 'none') verdict = 'decline';
	}

	let mu = null, doubling = null;
	if (verdict === 'growth') {
		const v0 = ci.value;
		mu = {
			value: v0, lo: ci.lo, hi: ci.hi, t0S: bins.t[li[best.i]], t1S: bins.t[li[best.j]], r2: ci.r2,
			se: ci.se, df: ci.df, nEff: ci.nEff, r1: ci.r1, n: ci.n, method: ci.method, fold,
			robust: null, lowerBound, precision: 'within-run',
		};
		if (fold === 1.5) notes.push('short_exponential');
		if (ci.fewPoints) notes.push('few_points');
		const width = tl[best.j] - tl[best.i];
		const near = search.acc.filter((a) => Math.abs(a.c - best.c) <= width).map((a) => a.b);
		mu.robust = median(near);
		if (mu.robust < 0.9 * v0) notes.push('window_sensitive');
		doubling = doublingTime(mu);
	}

	// 3. Lag: tangent at µmax back to the baseline on the ln scale (Zwietering). Never an OD-scale tangent.
	let lag = { value: null, reason: verdict === 'growth' ? null : 'no_growth', lo: null, hi: null, tS: null, mayBeLong: lowerBound, baselineSlope: null };
	if (mu) {
		const s = segl[best.i];
		const sr = ranges.find(([s0]) => bins.seg[s0] === s);
		const bIdx = baseIdx(sr[0], sr[1]);
		const bSet = new Set(bIdx);
		const lb = [];
		for (let k = 0; k < nl; k++) if (bSet.has(li[k])) lb.push(k);
		const f = ci.fit;
		if (lb.length < 3 || lb.length < bIdx.length / 2) lag.reason = 'baseline_below_detection';
		else {
			const y0 = median(lb.map((k) => yl[k]));
			const bSlope = olsFit(tl, yl, lb[0], lb[lb.length - 1]).b;
			lag.baselineSlope = bSlope;
			if (bSlope >= 0.5 * mu.value) lag.reason = 'already_growing';
			else if (bSlope < -0.1 * mu.value) lag.reason = 'baseline_falling';
			else {
				const lam = f.mt - (f.my - y0) / mu.value;
				const segStartH = tH[sr[0]];
				if (lam < segStartH || lam > tl[best.i]) lag.reason = 'inconsistent';
				else if (lam - segStartH < wH) lag.reason = 'none_detectable';
				else {
					const seL = (f.my - y0) * mu.se / (mu.value * mu.value);
					const tc = finite(mu.df) ? tInv(0.975, mu.df) : 1.96;
					lag = { ...lag, value: lam, reason: null, lo: lam - tc * seL, hi: lam + tc * seL, tS: p.t[0] + lam * HOUR };
				}
			}
		}
	}

	// Time to 2 x baseline (model-free companion to lag), on the display-smoothed bins.
	let timeTo2x = { value: null, tS: null, reason: 'not_reached' };
	if (xBase > xMin) {
		const sm = smoothBins(xb, ranges);
		const t2 = timeToLevel(tH, sm, 2 * xBase);
		if (t2 !== null) timeTo2x = { value: t2, tS: p.t[0] + t2 * HOUR, reason: null };
	} else timeTo2x.reason = 'baseline_below_detection';

	// 4. Plateau: |ln-slope| < 0.1·µmax over the last 10% of the segment or for 2 h after the maximum.
	let plateau = null;
	if (mu) {
		const lim = 0.1 * mu.value;
		const tEnd = tl[nl - 1], dur = tEnd - tl[0];
		const flat = (a, b) => {
			const idx = [];
			for (let k = 0; k < nl; k++) if (tl[k] >= a && tl[k] <= b) idx.push(k);
			return idx.length >= 3 && Math.abs(olsFit(tl, yl, idx[0], idx[idx.length - 1]).b) < lim;
		};
		const tMaxH = tH[iMax];
		plateau = flat(tEnd - 0.1 * dur, tEnd) || (tMaxH + 2 <= tEnd && flat(tMaxH, tMaxH + 2));
	}

	const startV = xBase, endV = rm[nb - 1];
	const change = { delta: endV - startV, fold: startV > 0 ? endV / startV : null, pct: startV > 0 ? (endV / startV - 1) * 100 : null, start: startV, end: endV };
	const auc = trapezoid(tH, xb, 1.5 * wH);

	let pioreactor = null;
	if (opts.gr && mu) {
		const g = prepare(opts.gr.tS, opts.gr.v, opts.aS, opts.bS, null);
		if (g && g.t.length > 1) {
			const gb = binData(g.t, g.x, g.seg, w);
			let k = -1;
			for (let i = 0; i < gb.v.length; i++) if (k < 0 || gb.v[i] > gb.v[k]) k = i;
			if (k >= 0) {
				const diffPct = (gb.v[k] - mu.value) / mu.value * 100;
				pioreactor = { peak: gb.v[k], tS: gb.t[k], diffPct, differs: Math.abs(diffPct) > 20 };
				if (pioreactor.differs) notes.push('pioreactor_rate_differs');
			}
		}
	}

	const out = {
		verdict, mu, doubling, lag,
		max: { value: rm[iMax], tS: bins.t[iMax], plateau, raw: rawMax },
		level: median(bins.v),
		min: { value: rm[iMin], tS: bins.t[iMin] },
		change, auc, fit: null, fitRefused: null, ...base, notes,
		belowDetection, segments: ranges.length,
		baseline: { value: xBase, sd: sBase, floor: xMin },
		foldMax: FC, endRatio, decline, trend, timeTo2x, plateau, lowerBound, precision: 'within-run', pioreactor,
	};
	if (lag.mayBeLong && lag.value !== null) notes.push('lag_may_be_long');
	if (opts.fit) fitGompertz(out, { tl, yl, segl, lag, best, search, rm, iMax, nl, wH, xRef, t0: p.t[0] });
	return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Optional model fit (section 5)

/** Zwietering modified Gompertz on Y = ln(x/x0): A·exp(−exp(µ·e/A·(λ − t) + 1)); p = [A, µ, λ]. */
export function gompertzY(p, t) {
	return p[0] * Math.exp(-Math.exp(p[1] * Math.E / p[0] * (p[2] - t) + 1));
}

/** Zwietering logistic on Y = ln(x/x0): A/(1 + exp(4µ/A·(λ − t) + 2)); p = [A, µ, λ]. */
export function zwieteringLogisticY(p, t) {
	return p[0] / (1 + Math.exp(4 * p[1] / p[0] * (p[2] - t) + 2));
}

/** Nelder–Mead minimiser (reflection 1, expansion 2, contraction 0.5, shrink 0.5): { x, f, iterations }. */
export function nelderMead(f, x0, { steps, maxIter = 2000, tol = 1e-12 } = {}) {
	const n = x0.length;
	const st = steps || x0.map((v) => 0.1 * Math.abs(v) || 0.1);
	let S = [x0.slice()];
	for (let i = 0; i < n; i++) S.push(x0.map((v, j) => v + (j === i ? st[j] : 0)));
	let F = S.map(f);
	let it = 0;
	for (; it < maxIter; it++) {
		const o = F.map((_, i) => i).sort((a, b) => F[a] - F[b]);
		S = o.map((i) => S[i]); F = o.map((i) => F[i]);
		if (it > 50 && Math.abs(F[n] - F[0]) < tol * (Math.abs(F[0]) + 1e-30)) break;
		const c = new Array(n).fill(0);
		for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[j] += S[i][j] / n;
		const xr = c.map((v, j) => v + (v - S[n][j])), fr = f(xr);
		if (fr < F[0]) {
			const xe = c.map((v, j) => v + 2 * (v - S[n][j])), fe = f(xe);
			if (fe < fr) { S[n] = xe; F[n] = fe; } else { S[n] = xr; F[n] = fr; }
		} else if (fr < F[n - 1]) { S[n] = xr; F[n] = fr; }
		else {
			const xc = c.map((v, j) => v + 0.5 * (S[n][j] - v)), fc = f(xc);
			if (fc < F[n]) { S[n] = xc; F[n] = fc; }
			else for (let i = 1; i <= n; i++) { S[i] = S[0].map((v, j) => v + 0.5 * (S[i][j] - v)); F[i] = f(S[i]); }
		}
	}
	let k = 0;
	for (let i = 1; i <= n; i++) if (F[i] < F[k]) k = i;
	return { x: S[k], f: F[k], iterations: it };
}

/** Least-squares fit of model(p, t) to Y by Nelder–Mead with two restarts; A and µ must stay positive. */
export function fitCurve(t, Y, model, start, { lamLo = -Infinity, lamHi = Infinity } = {}) {
	const sse = (q) => {
		if (!(q[0] > 0) || !(q[1] > 0) || q[2] < lamLo || q[2] > lamHi) return 1e30;
		let s = 0;
		for (let i = 0; i < t.length; i++) { const e = model(q, t[i]) - Y[i]; s += e * e; }
		return s;
	};
	let r = nelderMead(sse, start);
	for (let k = 0; k < 2; k++) r = nelderMead(sse, r.x);
	return { p: r.x, sse: r.f };
}

function runsZ(e) {
	let n1 = 0, n2 = 0, runs = 0, prev = 0;
	for (const v of e) {
		const s = v >= 0 ? 1 : -1;
		if (s > 0) n1++; else n2++;
		if (s !== prev) runs++;
		prev = s;
	}
	const n = n1 + n2;
	if (!n1 || !n2) return Infinity;
	const mean = 2 * n1 * n2 / n + 1;
	const v = 2 * n1 * n2 * (2 * n1 * n2 - n) / (n * n * (n - 1));
	return (runs - mean) / Math.sqrt(v);
}

// Gompertz fit with the refusal rules of section 5; parameter intervals would need the block bootstrap of the fit,
// which is not run here, so lo/hi are null (Hessian SEs are never reported: autocorrelation makes them too narrow).
function fitGompertz(out, c) {
	const refuse = (why) => { out.fit = null; out.fitRefused = why; };
	if (out.verdict !== 'growth') return refuse('no_growth');
	if (!out.plateau) return refuse('no_plateau');
	const mu = out.mu.value;
	// Diauxie: two separate clusters of steep windows (slope >= 0.5·µmax).
	const steep = c.search.acc.filter((a) => a.b >= 0.5 * mu).map((a) => [c.tl[a.i], c.tl[a.j]]).sort((p, q) => p[0] - q[0]);
	let clusters = 0, end = -Infinity;
	for (const [a, b] of steep) { if (a > end) clusters++; end = Math.max(end, b); }
	if (clusters >= 2) return refuse('diauxic');
	const s = c.segl[c.best.i];
	const idx = [];
	for (let k = 0; k < c.nl; k++) if (c.segl[k] === s) idx.push(k);
	const y0 = Math.log(c.xRef);
	const t = idx.map((k) => c.tl[k]), Y = idx.map((k) => c.yl[k] - y0);
	const A0 = Math.log(c.rm[c.iMax] / c.xRef);
	const between = Y.filter((v) => v >= 0.1 * A0 && v <= 0.9 * A0).length;
	if (between < 20) return refuse('too_few_transition_points');
	const lamLo = -c.wH, lamHi = t[t.length - 1];
	const start = [A0, mu, c.lag.value !== null ? c.lag.value : 0];
	const { p } = fitCurve(t, Y, gompertzY, start, { lamLo, lamHi });
	const e = Y.map((v, i) => v - gompertzY(p, t[i]));
	const my = Y.reduce((a, b) => a + b, 0) / Y.length;
	const ssr = e.reduce((a, b) => a + b * b, 0), syy = Y.reduce((a, b) => a + (b - my) ** 2, 0);
	const r2 = 1 - ssr / syy, r1 = lag1(e);
	if (r2 < 0.98) return refuse('poor_fit');
	// "Visible" pattern: residual SD above 1% of the rise A (about what a chart shows); below that the runs test
	// only sees rounding or tiny offsets, which every fine-binned fit has.
	const residSd = Math.sqrt(ssr / Math.max(e.length - 3, 1));
	if (residSd > 0.01 * p[0] && r1 > 0.9 && Math.abs(runsZ(e)) > 3) return refuse('systematic_misfit');
	if (Math.abs(p[2] - lamLo) < 1e-6 || Math.abs(p[2] - lamHi) < 1e-6) return refuse('at_bound');
	if (Math.abs(p[1] - mu) / mu > 0.25) return refuse('disagrees_with_window');
	out.fit = {
		model: 'gompertz', A: p[0], mu: p[1], lagH: p[2], K: Math.exp(y0 + p[0]), N0: Math.exp(y0), r: p[1],
		tMidS: c.t0 + (p[2] + p[0] / (p[1] * Math.E)) * HOUR, r2, residSd, r1,
		lo: null, hi: null,
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Window summary (section 8)

/**
 * Descriptive statistics of values x, with the autocorrelation-corrected 95% interval of the mean (section 8):
 * { n, mean, sd, median, q1, q3, iqr, min, max, meanCi: { lo, hi, se, nEff, df, r1 } }.
 */
export function describe(x) {
	const n = x.length;
	let mean = 0;
	for (let i = 0; i < n; i++) mean += x[i];
	mean /= n;
	let ss = 0;
	for (let i = 0; i < n; i++) ss += (x[i] - mean) ** 2;
	const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : NaN;
	const s = Float64Array.from(x).sort();
	const r1 = Math.min(Math.max(lag1(x), 0), 0.99);
	const ne = n * (1 - r1) / (1 + r1);
	const se = sd / Math.sqrt(ne);
	const df = Math.max(ne - 1, 1);
	const tc = tInv(0.975, df);
	return {
		n, mean, sd, median: quantile7(s, 0.5), q1: quantile7(s, 0.25), q3: quantile7(s, 0.75),
		iqr: quantile7(s, 0.75) - quantile7(s, 0.25), min: s[0], max: s[n - 1],
		meanCi: { lo: mean - tc * se, hi: mean + tc * se, se, nEff: ne, df, r1 },
	};
}

/**
 * Summary of any series over [aS, bS] on binned values (needs 10 bins; otherwise the statistics are null):
 * { n, nRaw, binS, mean, sd, median, q1, q3, iqr, min, max, meanCi, slope: { value, lo, hi } per hour,
 *   lnSlope: { value, lo, hi, pctPerH } | null (positive series only), notes }.
 */
export function summary(tS, v, aS, bS) {
	const notes = [];
	const nulls = { mean: null, sd: null, median: null, q1: null, q3: null, iqr: null, min: null, max: null, meanCi: null, slope: null, lnSlope: null };
	const p = prepare(tS, v, aS, bS, null);
	if (!p) return { n: 0, nRaw: 0, binS: null, ...nulls, notes: ['bad_input'] };
	const nRaw = p.t.length;
	if (nRaw < 2) return { n: nRaw, nRaw, binS: null, ...nulls, notes: ['too_few_points'] };
	const dtMed = medianStep(p.t);
	const w = Math.max(binWidthS(p.t[nRaw - 1] - p.t[0]), finite(dtMed) ? dtMed : 0);
	const bins = binData(p.t, p.x, p.seg, w);
	const n = bins.t.length;
	if (n < 10) return { n, nRaw, binS: w, ...nulls, notes: ['too_few_points'] };
	const tH = Float64Array.from(bins.t, (t) => (t - p.t[0]) / HOUR);
	const d = describe(bins.v);
	const s = slopeCi(tH, bins.v);
	let lnSlope = null;
	if (bins.v.every((x) => x > 0)) {
		const ls = slopeCi(tH, Float64Array.from(bins.v, Math.log));
		// loOls: the plain least-squares lower limit (no allowance for autocorrelation), for a quick "is it rising" test.
		const tcOls = n > 2 ? tInv(0.975, n - 2) : NaN;
		lnSlope = { value: ls.value, lo: ls.lo, hi: ls.hi, loOls: ls.value - tcOls * ls.seOls, r2: ls.r2, pctPerH: (Math.exp(ls.value) - 1) * 100 };
	}
	if (s.fewPoints) notes.push('few_points');
	return { ...d, nRaw, binS: w, slope: { value: s.value, lo: s.lo, hi: s.hi, se: s.se, nEff: s.nEff }, lnSlope, notes };
}

// ---------------------------------------------------------------------------------------------------------------
// Comparisons (section 7)

function rateOf(g) {
	const m = g && g.mu;
	if (!m || !(m.value > 0)) return null;
	const se = finite(m.se) ? m.se : (m.hi - m.lo) / (2 * 1.96);
	return finite(se) ? { value: m.value, se, lo: m.lo, hi: m.hi } : null;
}

/**
 * One run against one run (section 7.1): ratio of µmax with a 95% interval from each run's own precision. No
 * p-value: with one run each, run-to-run variation cannot be separated from the condition.
 * { ratio: { value, lo, hi, seLn } | null, faster, basis: 'within-run', overlap, reason, lowerBound }.
 */
export function compareTwo(a, b) {
	const ra = rateOf(a), rb = rateOf(b);
	const lowerBound = !!((a && a.lowerBound) || (b && b.lowerBound));
	if (!ra || !rb) {
		return { ratio: null, faster: null, basis: 'within-run', overlap: null, reason: !ra && !rb ? 'no_rates' : !ra ? 'a_no_rate' : 'b_no_rate', lowerBound };
	}
	const R = ra.value / rb.value;
	const seLn = Math.sqrt((ra.se / ra.value) ** 2 + (rb.se / rb.value) ** 2);
	const lo = Math.exp(Math.log(R) - 1.96 * seLn), hi = Math.exp(Math.log(R) + 1.96 * seLn);
	const faster = lo > 1 ? 'a' : hi < 1 ? 'b' : 'same';
	const overlap = finite(ra.lo) && finite(rb.lo) ? ra.lo <= rb.hi && rb.lo <= ra.hi : null;
	return { ratio: { value: R, lo, hi, seLn }, faster, basis: 'within-run', overlap, reason: null, lowerBound };
}

function meanSd(x) {
	const n = x.length;
	const m = x.reduce((a, b) => a + b, 0) / n;
	const v = n > 1 ? x.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1) : NaN;
	return { m, v, sd: Math.sqrt(v) };
}

/** Welch t-test of mean(x) − mean(y): { diff, lo, hi, se, t, df, p }. */
export function welch(x, y) {
	const A = meanSd(x), B = meanSd(y);
	const va = A.v / x.length, vb = B.v / y.length;
	const se = Math.sqrt(va + vb);
	const diff = A.m - B.m;
	const t = diff / se;
	const df = (va + vb) ** 2 / (va * va / (x.length - 1) + vb * vb / (y.length - 1));
	const tc = tInv(0.975, df);
	return { diff, lo: diff - tc * se, hi: diff + tc * se, se, t, df, p: tP2(t, df) };
}

function logChoose(n, k) { return lnGamma(n + 1) - lnGamma(k + 1) - lnGamma(n - k + 1); }

/** Exact two-sided Mann–Whitney test with midranks for ties (DP over ranks): { u, p, minP }. */
export function mannWhitney(x, y) {
	const n1 = x.length, n2 = y.length, N = n1 + n2;
	const all = [...x.map((v) => [v, 0]), ...y.map((v) => [v, 1])].sort((p, q) => p[0] - q[0]);
	const r2 = new Array(N);
	for (let i = 0; i < N;) {
		let j = i;
		while (j + 1 < N && all[j + 1][0] === all[i][0]) j++;
		for (let k = i; k <= j; k++) r2[k] = i + j + 2; // doubled midrank
		i = j + 1;
	}
	let uObs = 0;
	for (const a of x) for (const b of y) uObs += a > b ? 1 : a === b ? 0.5 : 0;
	const total = r2.reduce((a, b) => a + b, 0);
	// dp[k][s]: probability-weighted count of k-subsets with doubled-rank sum s (normalised at the end).
	let dp = Array.from({ length: n1 + 1 }, () => new Float64Array(total + 1));
	dp[0][0] = 1;
	for (let i = 0; i < N; i++) {
		const r = r2[i];
		for (let k = Math.min(i + 1, n1); k >= 1; k--) {
			const cur = dp[k], prev = dp[k - 1];
			for (let s = total; s >= r; s--) if (prev[s - r]) cur[s] += prev[s - r];
		}
	}
	const C = Math.exp(logChoose(N, n1));
	const mid = n1 * n2 / 2, dObs = Math.abs(uObs - mid);
	let cnt = 0;
	const row = dp[n1];
	for (let s = 0; s <= total; s++) {
		if (!row[s]) continue;
		const u = s / 2 - n1 * (n1 + 1) / 2;
		if (Math.abs(u - mid) >= dObs - 1e-9) cnt += row[s];
	}
	return { u: uObs, p: Math.min(1, cnt / C), minP: Math.min(1, 2 / C) };
}

/** Permutation test on the absolute mean difference: exact when C(n1+n2, n1) <= 200,000, else 20,000 shuffles. */
export function permutationTest(x, y, { rng = mulberry32(1), perms = 20000 } = {}) {
	const all = [...x, ...y], n1 = x.length, N = all.length;
	const total = all.reduce((a, b) => a + b, 0);
	const sum = x.reduce((a, b) => a + b, 0);
	const stat = (s) => Math.abs(s / n1 - (total - s) / (N - n1));
	const obs = stat(sum) - 1e-12;
	const C = Math.exp(logChoose(N, n1));
	if (C <= 200000) {
		let cnt = 0, tot = 0;
		const rec = (start, k, s) => {
			if (k === n1) { tot++; if (stat(s) >= obs) cnt++; return; }
			for (let i = start; i <= N - (n1 - k); i++) rec(i + 1, k + 1, s + all[i]);
		};
		rec(0, 0, 0);
		return { p: cnt / tot, exact: true };
	}
	const a = all.slice();
	let cnt = 0;
	for (let r = 0; r < perms; r++) {
		let s = 0;
		for (let i = 0; i < n1; i++) {
			const j = i + Math.floor(rng() * (N - i));
			const tmp = a[i]; a[i] = a[j]; a[j] = tmp;
			s += a[i];
		}
		if (stat(s) >= obs) cnt++;
	}
	return { p: (cnt + 1) / (perms + 1), exact: false };
}

/** Hedges g with its approximate 95% interval: { g, d, sp, J, se, lo, hi }. */
export function hedges(x, y) {
	const A = meanSd(x), B = meanSd(y), n1 = x.length, n2 = y.length;
	const sp = Math.sqrt(((n1 - 1) * A.v + (n2 - 1) * B.v) / (n1 + n2 - 2));
	const d = (A.m - B.m) / sp, J = 1 - 3 / (4 * (n1 + n2) - 9), g = J * d;
	const se = Math.sqrt((n1 + n2) / (n1 * n2) + g * g / (2 * (n1 + n2)));
	return { g, d, sp, J, se, lo: g - 1.96 * se, hi: g + 1.96 * se };
}

/** Holm-adjusted p-values (same order as given). */
export function holm(ps) {
	const m = ps.length;
	const o = ps.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0]);
	const out = new Array(m);
	let run = 0;
	o.forEach(([p, i], k) => { run = Math.max(run, Math.min(1, p * (m - k))); out[i] = run; });
	return out;
}

/**
 * Replicate groups, one value per run (section 7.2). Welch on ln(metric) gives the ratio of geometric means
 * (primary when every value is positive); the plain-scale Welch gives the difference. Rank and permutation tests
 * need 4 per group to be able to reach p < 0.05. opts: { log: true | false | 'auto', rng }.
 */
export function compareGroups(xs, ys, opts = {}) {
	const xa = (xs || []).filter(finite), ya = (ys || []).filter(finite);
	const nA = xa.length, nB = ya.length;
	const A = nA ? meanSd(xa) : null, B = nB ? meanSd(ya) : null;
	const two = nA >= 2 && nB >= 2, enough = nA >= 3 && nB >= 3;
	const res = {
		nA, nB, meanA: A ? A.m : null, meanB: B ? B.m : null, sdA: A && nA > 1 ? A.sd : null, sdB: B && nB > 1 ? B.sd : null,
		diff: { value: A && B ? A.m - B.m : null, lo: null, hi: null }, ratio: null,
		welch: null, mannWhitney: null, permutation: null, hedgesG: null, hedges: null,
		enough, minP: null, canReachSignificance: false, notes: [],
	};
	if (!A || !B) { res.notes.push('empty_group'); return res; }
	const logOk = opts.log === false ? false : xa.every((v) => v > 0) && ya.every((v) => v > 0);
	if (logOk) res.ratio = { value: Math.exp(meanSd(xa.map(Math.log)).m - meanSd(ya.map(Math.log)).m), lo: null, hi: null, t: null, df: null, p: null };
	if (!two) { res.notes.push('too_few_runs'); return res; }
	const mw = mannWhitney(xa, ya);
	res.mannWhitney = { u: mw.u, p: mw.p };
	res.minP = mw.minP;
	res.canReachSignificance = mw.minP < 0.05;
	if (!res.canReachSignificance) res.notes.push('cannot_reach_significance');
	res.permutation = permutationTest(xa, ya, { rng: opts.rng || mulberry32(1) });
	const h = hedges(xa, ya);
	if (finite(h.g)) { res.hedgesG = h.g; res.hedges = { g: h.g, lo: h.lo, hi: h.hi, approximate: true }; }
	if (!enough) { res.notes.push('too_few_for_interval'); return res; }
	const w = welch(xa, ya);
	if (finite(w.t)) {
		res.welch = { t: w.t, df: w.df, p: w.p };
		res.diff = { value: w.diff, lo: w.lo, hi: w.hi };
	}
	if (logOk) {
		const wl = welch(xa.map(Math.log), ya.map(Math.log));
		if (finite(wl.t)) res.ratio = { value: Math.exp(wl.diff), lo: Math.exp(wl.lo), hi: Math.exp(wl.hi), t: wl.t, df: wl.df, p: wl.p };
	}
	return res;
}
