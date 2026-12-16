// Plain-language sentences from stats.js results (templates: research/stats-method.md section 9).
// British English, short sentences: at most two per result plus at most one caveat. Never overclaim: one run per
// condition shows measurement precision only, so n = 1 comparisons carry no p-value and say so.

const DASH = '–';
const MINUS = '−';

function ok(x) { return typeof x === 'number' && Number.isFinite(x); }

function decimalsFor(x, n) {
	if (!ok(x) || x === 0) return Math.max(0, n - 1);
	const r = Number(x.toPrecision(n));
	return Math.min(20, Math.max(0, n - 1 - Math.floor(Math.log10(Math.abs(r)))));
}

function fixed(x, d) {
	if (!ok(x)) return DASH;
	const s = x.toFixed(d);
	return /^-0(\.0*)?$/.test(s) ? s.slice(1) : s.replace('-', MINUS);
}

// Decimals for a value and its range: 2 significant figures, up to 2 more until value and ends print differently
// (so a ratio of 1.054 (1.043 to 1.066) does not read '1.1 (1.0 to 1.1)'); a range narrower than that (noise-free
// data) is shown at the plain precision rather than as a string of zeros.
function rangeDecimals(v, lo, hi) {
	const d0 = decimalsFor(v, 2);
	for (let d = d0; d <= d0 + 2; d++) {
		const a = fixed(lo, d), m = fixed(v, d), z = fixed(hi, d);
		if (a !== m && m !== z) return d;
	}
	for (let d = d0; d <= d0 + 2; d++) if (fixed(lo, d) !== fixed(hi, d)) return d;
	return d0;
}

/** Number formatting helpers shared by the sentences and the stats table. */
export const fmt = {
	/** x to n significant figures, without exponent notation ('0.0012', '1200'); en dash when not finite. */
	sig(x, n = 2) {
		if (!ok(x)) return DASH;
		if (x === 0) return '0';
		return fixed(Number(x.toPrecision(n)), decimalsFor(x, n));
	},
	/** Value with its interval, e.g. '0.42 (0.39 to 0.45) per hour'; adds a figure when the ends would print alike. */
	interval(v, lo, hi, unit = '') {
		const tail = unit ? ` ${unit}` : '';
		if (!ok(lo) || !ok(hi)) return `${fmt.sig(v, 2)}${tail}`;
		const d = rangeDecimals(v, lo, hi);
		return `${fixed(v, d)} (${fixed(lo, d)} to ${fixed(hi, d)})${tail}`;
	},
	/** Bare range 'lo to hi' at the precision interval() would use for v. */
	range(v, lo, hi) {
		const d = rangeDecimals(v, lo, hi);
		return { v: fixed(v, d), lo: fixed(lo, d), hi: fixed(hi, d) };
	},
	/** Duration in hours as '45 min', '2 h 05 min' (under a day) or '88 h'. */
	hours(h) {
		if (!ok(h) || h < 0) return DASH;
		const m = Math.round(h * 60);
		if (m < 60) return `${m} min`;
		if (h < 24) return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
		return `${Math.round(h)} h`;
	},
	/** A time point in hours, '5.2 h' style (one decimal under 100 h). */
	at(h) {
		if (!ok(h)) return DASH;
		return `${fixed(h, Math.abs(h) < 100 ? 1 : 0)} h`;
	},
	/** Percentage: whole numbers from 10 up, else 2 significant figures. */
	pct(x) {
		if (!ok(x)) return DASH;
		return Math.abs(x) >= 10 ? `${fixed(Math.round(x), 0)}%` : `${fmt.sig(x, 2)}%`;
	},
	/** Fold change, '1.3-fold' or '24-fold'. */
	fold(x) {
		if (!ok(x)) return DASH;
		return `${Math.abs(x) >= 10 ? fixed(Math.round(x), 0) : fmt.sig(x, 2)}-fold`;
	},
	/** p-value: 'p < 0.001' or 'p = 0.012'. */
	p(p) {
		if (!ok(p)) return DASH;
		return p < 0.001 ? 'p < 0.001' : `p = ${fmt.sig(p, 2)}`;
	},
	/** OD value to 2 significant figures (uncalibrated units). */
	od(x) { return fmt.sig(x, 2); },
};

const OD = 'OD (how cloudy the culture is)';

function hoursSinceStart(g, tS) {
	return ok(tS) && ok(g.tStartS) ? (tS - g.tStartS) / 3600 : NaN;
}

function growthCaveat(g) {
	const has = (k) => Array.isArray(g.notes) && g.notes.includes(k);
	if (has('spiky')) return 'Many readings were spikes, often bubbles, so treat these numbers with care.';
	if (has('few_points')) return 'Few independent points went into this rate, so its range is rough.';
	if (has('window_sensitive')) return 'The peak rate depends on the exact stretch chosen; nearby stretches give lower values.';
	if (g.lowerBound) {
		return g.lag && ok(g.lag.value)
			? 'Without a blank (media-only reading), the growth rate here is probably an underestimate and the lag an overestimate.'
			: 'Without a blank (media-only reading), growth rates here are probably underestimates.';
	}
	if (has('short_exponential')) return 'The fast-growth phase was short, under one doubling, so this rate is less certain.';
	if (g.max && g.max.plateau === false && ok(g.max.value)) {
		return `Highest OD reached: ${fmt.od(g.max.value)} at ${fmt.at(hoursSinceStart(g, g.max.tS))}; it was still rising when the run ended.`;
	}
	return null;
}

/** Up to three sentences on one growth result (two plus an optional caveat). */
export function explainGrowth(g, name) {
	const who = name || 'this run';
	if (!g || g.verdict === 'insufficient' || !ok(g.foldMax)) {
		return [`Too little data for ${who}: at least 1 hour of readings is needed.`];
	}
	if (g.verdict === 'growth' && g.mu) {
		const lag = g.lag || {};
		let lagPart = '';
		if (ok(lag.value)) lagPart = `, after a lag (delay before fast growth) of ${fmt.hours(lag.value)}`;
		else if (lag.reason === 'already_growing') lagPart = '; it was already growing when recording began';
		const from = g.change && ok(g.change.start) ? g.change.start : g.baseline && g.baseline.value;
		const s1 = ok(from) && ok(g.max.value)
			? `Growth detected in ${who}: ${OD} rose ${fmt.fold(g.foldMax)}, from ${fmt.od(from)} to ${fmt.od(g.max.value)}${lagPart}.`
			: `Growth detected in ${who}: ${OD} rose ${fmt.fold(g.foldMax)}${lagPart}.`;
		const m = g.mu;
		const r = fmt.range(m.value, m.lo, m.hi);
		const d = g.doubling && ok(g.doubling.value) ? `; doubling time ${fmt.hours(g.doubling.value)}` : '';
		const s2 = `Fastest growth rate: ${r.v} per hour (95% range ${r.lo} to ${r.hi}, this run's measurement precision), `
			+ `between ${fmt.at(hoursSinceStart(g, m.t0S)).replace(' h', '')} and ${fmt.at(hoursSinceStart(g, m.t1S))}${d}.`;
		const c = growthCaveat(g);
		return c ? [s1, s2, c] : [s1, s2];
	}
	if (g.verdict === 'decline' && g.decline) {
		return [
			`No growth rate to measure in ${who}: ${OD} fell by ${fmt.pct(g.decline.pct)} over ${fmt.hours(g.decline.overH)}.`,
			'A fall like this can come from settling, sensor drift or evaporation, not only cell death.',
		];
	}
	if (g.verdict === 'unclear') {
		// Under 1.5-fold with no measurable rate reads as no growth, as in the Numbers cell and the chart's verdict line.
		const s1 = g.foldMax < 1.5
			? `${who}: ${OD} rose ${fmt.fold(g.foldMax)}, too small a rise to measure a growth rate.`
			: `Unclear for ${who}: ${OD} rose ${fmt.fold(g.foldMax)}, but no steady fast-growth phase could be measured.`;
		if (g.decline) return [s1, `It then fell by ${fmt.pct(g.decline.pct)}, which can come from settling, sensor drift or evaporation.`];
		return [s1];
	}
	const base = g.baseline && g.baseline.value;
	const devs = [g.max && g.max.value, g.min && g.min.value].filter(ok).map((x) => Math.abs(x / base - 1) * 100);
	const within = ok(base) && base > 0 && devs.length ? Math.max(...devs) : NaN;
	return [ok(within)
		? `No growth rate to measure in ${who}: ${OD} stayed within ±${fmt.pct(Math.max(within, 0.1))} of its starting level.`
		: `No growth rate to measure in ${who}.`];
}

function orient(c, nameA, nameB) {
	const r = c.ratio;
	if (r.value >= 1) return { fast: nameA, slow: nameB, v: r.value, lo: r.lo, hi: r.hi };
	return { fast: nameB, slow: nameA, v: 1 / r.value, lo: 1 / r.hi, hi: 1 / r.lo };
}

/** Sentences for one run against one run: the ratio (faster run first), the n = 1 caveat, and at most one more. */
export function explainCompareTwo(c, nameA, nameB, ga, gb) {
	const A = nameA || 'run A', B = nameB || 'run B';
	if (!c || !c.ratio) {
		const missing = c && c.reason === 'a_no_rate' ? A : c && c.reason === 'b_no_rate' ? B : null;
		return [missing
			? `No growth-rate comparison: ${missing} has no measured growth rate.`
			: 'No growth-rate comparison: neither run has a measured growth rate.'];
	}
	const o = orient(c, A, B);
	const r = fmt.range(o.v, o.lo, o.hi);
	const s1 = c.faster === 'same'
		? `${o.fast} grew ${r.v}× faster than ${o.slow} (95% range ${r.lo} to ${r.hi}×), not a measurable difference.`
		: `${o.fast} grew ${r.v}× faster than ${o.slow} (95% range ${r.lo} to ${r.hi}×).`;
	const s2 = 'With one run each this is not proof of a difference.';
	const noBlank = [ga, gb].filter((g) => g && g.lowerBound).length;
	if (noBlank === 2) return [s1, s2, 'Neither run had a blank (media-only reading), so both rates are probably underestimates.'];
	if (noBlank === 1) return [s1, s2, 'One run had no blank (media-only reading), so its rate is probably an underestimate.'];
	return [s1, s2];
}

// "B grew 1.5× faster than A" style phrases per measure; big = the group with the larger value, r = big / small.
function ratioPhrase(key, big, small, r, what) {
	if (key === 'mu') return `${big} grew ${r}× faster than ${small}`;
	if (key === 'doubling') return `${small} doubled ${r}× faster than ${big}`;
	if (key === 'lag') return `${big}'s lag was ${r}× longer than ${small}'s`;
	if (key === 'max') return `${big} reached ${r}× the highest OD of ${small}`;
	return `${big}'s ${what} was ${r}× ${small}'s`;
}

/**
 * Sentences for replicate groups (one value per run): the effect as a ratio above 1 with the larger group first, its
 * range, then whether chance could explain it. measureKey ('mu', 'doubling', 'lag', 'max', ...) picks the wording.
 * Small-n caveats about the rank test live in methodNote(), not here.
 */
export function explainGroups(c, nameA, nameB, measureLabel, measureKey = null) {
	const A = nameA || 'group A', B = nameB || 'group B', what = measureLabel || 'value';
	if (!c || c.nA < 2 || c.nB < 2) {
		const nA = c ? c.nA : 0, nB = c ? c.nB : 0;
		return [`Too few repeat runs to compare ${what}: ${A} has ${nA} and ${B} has ${nB}; at least 2 each are needed.`];
	}
	const sd = (x) => (ok(x) ? ` (SD, spread between runs, ${fmt.sig(x, 2)})` : '');
	if (!c.enough) {
		return [
			`${A}: mean ${what} ${fmt.sig(c.meanA, 3)}${sd(c.sdA)} from ${c.nA} runs; ${B}: ${fmt.sig(c.meanB, 3)}${sd(c.sdB)} from ${c.nB} runs.`,
			'With fewer than 3 runs per group, no range or test is given.',
		];
	}
	const counts = c.nA === c.nB ? `${c.nA} runs each` : `${c.nA} and ${c.nB} runs`;
	let s1, p;
	if (c.ratio && ok(c.ratio.lo) && ok(c.ratio.hi) && c.ratio.value > 0) {
		const up = c.ratio.value >= 1;
		const r = up ? fmt.range(c.ratio.value, c.ratio.lo, c.ratio.hi) : fmt.range(1 / c.ratio.value, 1 / c.ratio.hi, 1 / c.ratio.lo);
		p = c.ratio.p;
		s1 = `${ratioPhrase(measureKey, up ? A : B, up ? B : A, r.v, what)} (${counts}; 95% range ${r.lo} to ${r.hi}×).`;
	} else {
		const d = c.diff;
		const up = d.value >= 0;
		const r = fmt.range(Math.abs(d.value), up ? d.lo : -d.hi, up ? d.hi : -d.lo);
		p = c.welch && c.welch.p;
		s1 = `${up ? A : B}'s ${what} was ${r.v} higher than ${up ? B : A}'s (${counts}; 95% range ${r.lo} to ${r.hi}).`;
	}
	if (!ok(p)) return [s1];
	return [s1, p < 0.05 ? `A gap this big would rarely happen by chance (${fmt.p(p)}).` : `The gap could well be chance (${fmt.p(p)}).`];
}

// Hours as '90 h' (10 and up) or '2.5 h'.
const hShort = (h) => `${Math.abs(h) >= 10 ? Math.round(h) : String(Number(h.toPrecision(2)))} h`;
// A level as '0.008' (2 significant figures, trailing zeros dropped).
const level = (x) => (ok(x) && Math.abs(x) >= 1e-4 ? String(Number(x.toPrecision(2))) : fmt.sig(x, 2));

/**
 * One short line per run for a chart's verdict strip: 'leader: doubled every 1.55 h after a 10.5 h lag',
 * 'GLAS26DEC: OD rose 1.3-fold to 0.0085 by 31 h, then fell 18%; too small a rise to measure a growth rate'. opts.hours = the window's length (for "for 90 h").
 */
export function verdictLine(g, name, { hours = null } = {}) {
	const who = name || 'This run';
	const forH = ok(hours) && hours > 0 ? ` for ${hShort(hours)}` : '';
	if (!g || g.verdict === 'insufficient' || !ok(g.foldMax)) return `${who}: too little data here`;
	if (g.verdict === 'growth' && g.mu) {
		const lag = g.lag && ok(g.lag.value) ? ` after a ${fmt.sig(g.lag.value, 3)} h lag` : '';
		if (g.doubling && ok(g.doubling.value)) return `${who}: doubled every ${fmt.sig(g.doubling.value, 3)} h${lag}`;
		return `${who}: grew ${fmt.sig(g.mu.value, 3)} per hour at its fastest${lag}`;
	}
	// Anything else says what the OD did, in plain numbers: a rise with its size, peak and when, then any fall.
	const r = riseOf(g);
	if (r) {
		const then = r.fallPct >= 10 ? `, then fell ${fmt.pct(r.fallPct)}` : '';
		const tail = g.foldMax >= 1.5 ? ', with no steady growth phase to measure' : '; too small a rise to measure a growth rate';
		return `${who}: OD rose ${fmt.fold(g.foldMax)}${r.peak !== null ? ` to ${level(r.peak)}` : ''}${r.byH !== null ? ` by ${hShort(r.byH)}` : ''}${then}${tail}`;
	}
	if (g.decline) return `${who}: OD fell ${fmt.pct(g.decline.pct)}${forH ? ` over ${hShort(hours)}` : ''}, with no rise to measure`;
	const lv = ok(g.level) ? g.level : g.baseline && g.baseline.value;
	return ok(lv) ? `${who}: OD stayed near ${level(lv)}${forH}, with no rise to measure` : `${who}: no rise to measure`;
}

/** A rise of at least 1.1-fold: { peak, byH (hours since start, or null), fallPct (from the peak to the end) }, else null. */
function riseOf(g) {
	if (!g || !ok(g.foldMax) || g.foldMax < 1.1) return null;
	const m = g.max && ok(g.max.value) ? g.max : null;
	const byH = m && ok(m.tS) ? m.tS / 3600 : null;
	let fallPct = ok(g.endRatio) && g.foldMax > 0 ? Math.max(0, (1 - g.endRatio / g.foldMax) * 100) : 0;
	if (!ok(g.endRatio) && g.decline && ok(g.decline.pct)) fallPct = g.decline.pct;
	return { peak: m ? m.value : null, byH: byH !== null && byH >= 0 ? byH : null, fallPct };
}

/** Short visible reason under a "No growth" or "Unclear" cell: 'OD stayed near 0.008', 'OD fell 13%'. */
export function verdictReasonShort(g) {
	if (!g || g.verdict === 'insufficient' || g.verdict === 'growth') return null;
	const r = riseOf(g);
	if (r) return `rose ${fmt.fold(g.foldMax)}${r.fallPct >= 10 ? `, then fell ${fmt.pct(r.fallPct)}` : ''}`;
	if (g.decline) return `OD fell ${fmt.pct(g.decline.pct)}`;
	const lv = ok(g.level) ? g.level : g.baseline && g.baseline.value;
	return ok(lv) ? `OD stayed near ${level(lv)}` : null;
}

/** Short "how this is worked out" sentences for the stats block disclosure. */
export function methodNote() {
	return [
		'Readings are cleaned of spikes, then grouped into 1 to 15 minute bins, each the median of its readings.',
		'The fastest growth rate is the steepest straight stretch of log OD that spans at least one doubling.',
		'Ranges allow for readings that follow each other closely; they show how precisely one run was measured, not how much runs vary.',
		'Lag is where that steepest line meets the starting level; without a blank, rates read low and lags long.',
		'Comparing conditions needs repeat runs: at least 3 per condition for a range, and 4 for a test that can reach significance.',
		'Groups are compared with a Welch t-test on log values (the p-value); a rank test with 3 runs per group cannot reach significance, and a gap that could be chance does not mean no difference.',
	];
}
