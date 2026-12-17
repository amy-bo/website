// Deterministic simulated example runs (two groups of three replicates). Everything here is invented data.

const STEP_S = 30;
const HOURS = 30;
const N = (HOURS * 3600) / STEP_S + 1;
const GR_EVERY = 20;
const TEMP_EVERY = 2;

const CATEGORIES = [
	{ key: 'critical', label: 'Critical setting change', priority: 1 },
	{ key: 'fault', label: 'Fault or interruption', priority: 2 },
	{ key: 'lab', label: 'Lab note', priority: 3 },
	{ key: 'job', label: 'Job start or stop', priority: 4 },
];

const SPECS = [
	{ slug: 'a1', group: 'A', tempC: 30, mu: 0.45, lag: 4, K: 1.1, seed: 1101, t0Ms: 1796115600000 },
	{ slug: 'a2', group: 'A', tempC: 30, mu: 0.45, lag: 4, K: 1.1, seed: 1102, t0Ms: 1796116200000 },
	{ slug: 'a3', group: 'A', tempC: 30, mu: 0.45, lag: 4, K: 1.1, seed: 1103, t0Ms: 1796116800000 },
	{ slug: 'b1', group: 'B', tempC: 37, mu: 0.75, lag: 2.5, K: 1.4, seed: 2201, t0Ms: 1796288400000 },
	{ slug: 'b2', group: 'B', tempC: 37, mu: 0.75, lag: 2.5, K: 1.4, seed: 2202, t0Ms: 1796289000000 },
	{ slug: 'b3', group: 'B', tempC: 37, mu: 0.75, lag: 2.5, K: 1.4, seed: 2203, t0Ms: 1796289600000 },
];

const ANGLES = [
	{ angle: 45, gain: 0.55 },
	{ angle: 90, gain: 1 },
	{ angle: 135, gain: 0.4 },
];

/** Group hints for the example runs, keyed by run id. */
export const exampleGroups = {
	'example/a1': 'Example A: 30 °C',
	'example/a2': 'Example A: 30 °C',
	'example/a3': 'Example A: 30 °C',
	'example/b1': 'Example B: 37 °C',
	'example/b2': 'Example B: 37 °C',
	'example/b3': 'Example B: 37 °C',
};

/** Seeded pseudo-random generator (mulberry32) returning floats in [0, 1). */
export function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Standard normal deviate from a uniform generator (Box-Muller). */
function gauss(rnd) {
	const u = Math.max(rnd(), 1e-12);
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}

/** Noise-free logistic OD at t hours with a smooth lag. */
function curve(tH, p) {
	const d = tH - p.lag;
	const te = 0.5 * (d + Math.sqrt(d * d + 1));
	return p.K / (1 + (p.K / p.n0 - 1) * Math.exp(-p.mu * te));
}

/** Simulate one run from its spec. */
function simulate(spec) {
	const rnd = mulberry32(spec.seed);
	const vary = () => 1 + 0.08 * gauss(rnd);
	const p = { mu: spec.mu * vary(), lag: spec.lag * vary(), K: spec.K * vary(), n0: 0.04 * vary() };
	const t = new Float64Array(N);
	for (let i = 0; i < N; i++) t[i] = i * STEP_S;

	const clean = new Float64Array(N);
	for (let i = 0; i < N; i++) clean[i] = curve(t[i] / 3600, p) * (1 + 0.012 * gauss(rnd)) + 0.0015 * gauss(rnd);

	const spikeAt = new Map();
	for (let k = 0; k < 10; k++) {
		const i = 40 + Math.floor(rnd() * (N - 80));
		const len = 1 + Math.floor(rnd() * 3);
		const amp = 0.4 + rnd() * 1.1;
		for (let j = 0; j < len; j++) spikeAt.set(i + j, amp);
	}

	const series = {};
	for (const { angle, gain } of ANGLES) {
		const v = new Float64Array(N);
		const g = gain * (1 + 0.02 * gauss(rnd));
		for (let i = 0; i < N; i++) {
			const base = Math.max(clean[i], 0.004) * g;
			const spike = spikeAt.has(i) ? 1 + spikeAt.get(i) * (0.8 + 0.4 * rnd()) : 1;
			v[i] = Math.max(base * spike + 0.001 * gauss(rnd) * gain, 0.001);
		}
		series['od' + angle] = { key: 'od' + angle, kind: 'od', label: `OD ${angle}°`, unit: 'OD (a.u.)', t, v };
	}

	// Growth rate: slope of ln OD (spike-free) over a 1 h window, one value per 10 min.
	const ln = new Float64Array(N);
	for (let i = 0; i < N; i++) ln[i] = Math.log(Math.max(clean[i], 0.004));
	const half = 60;
	const avg = (c) => {
		let s = 0;
		let n = 0;
		for (let j = Math.max(0, c - 10); j <= Math.min(N - 1, c + 10); j++) {
			s += ln[j];
			n++;
		}
		return s / n;
	};
	const grLen = Math.ceil(N / GR_EVERY);
	const grT = new Float64Array(grLen);
	const grV = new Float64Array(grLen);
	for (let k = 0; k < grLen; k++) {
		const c = k * GR_EVERY;
		const a = Math.max(0, c - half);
		const b = Math.min(N - 1, c + half);
		grT[k] = t[c];
		grV[k] = ((avg(b) - avg(a)) / ((b - a) * STEP_S)) * 3600;
	}
	series.gr = { key: 'gr', kind: 'gr', label: 'Growth rate', unit: 'per hour', t: grT, v: grV };

	const tpLen = Math.ceil(N / TEMP_EVERY);
	const tpT = new Float64Array(tpLen);
	const tpV = new Float64Array(tpLen);
	for (let k = 0; k < tpLen; k++) {
		const ts = t[k * TEMP_EVERY];
		tpT[k] = ts;
		const h = ts / 3600;
		tpV[k] = 22 + (spec.tempC - 22) * (1 - Math.exp(-h / 0.4)) + 0.15 * Math.sin(h * 1.7) + 0.05 * gauss(rnd);
	}
	series.temp = { key: 'temp', kind: 'temp', label: 'Temperature', unit: '°C', t: tpT, v: tpV };

	const groupLabel = spec.group === 'A' ? 'A' : 'B';
	const upper = spec.slug.toUpperCase();
	const entries = [
		[0, 'job', 'info', 'stirring', 'Stirring started at 500 rpm'],
		[60, 'job', 'info', 'od_reading', 'OD reading started at 45°, 90° and 135°'],
		[1800, 'critical', 'notice', 'temperature_automation', `Temperature target set to ${spec.tempC} °C`],
		[Math.round(p.lag * 3600), 'lab', 'info', 'note', 'Culture looks cloudier by eye'],
		[Math.round(16.5 * 3600), 'fault', 'warning', 'od_reading', 'Bubble in the vial, readings jumped briefly'],
		[24 * 3600, 'lab', 'info', 'note', `Example ${groupLabel}: vial checked, no change needed`],
	];
	const log = entries.map(([ts, cat, level, task, msg]) => ({
		t: ts,
		iso: new Date(spec.t0Ms + ts * 1000).toISOString(),
		cat,
		level,
		msg,
		src: 'simulated',
		task,
	}));
	const categories = CATEGORIES.map((c) => ({ ...c, count: log.filter((e) => e.cat === c.key).length }));

	return {
		id: 'example/' + spec.slug,
		slug: spec.slug,
		label: `Example ${upper} (${spec.tempC} °C)`,
		unit: 'example',
		blurb: 'Simulated data for trying the lab. Not a real experiment.',
		origin: 'example',
		simulated: true,
		t0Ms: spec.t0Ms,
		t0What: 'simulated inoculation',
		endS: t[N - 1],
		series,
		log,
		categories,
		periods: [],
		sparge: [],
	};
}

/** Six deterministic simulated runs (A1 to A3 at 30 °C, B1 to B3 at 37 °C), 30 h at one reading per 30 s. */
export function exampleRuns() {
	return SPECS.map(simulate);
}
