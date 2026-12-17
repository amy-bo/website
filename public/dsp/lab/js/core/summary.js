// One line about an experiment, from what its Pioreactor recorded: unit, dates and length, OD angles and how often,
// the electrolysis settings, CO₂ sparges, temperature and the number of log entries. Pure: no DOM.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function median(xs) {
	const v = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
	if (!v.length) return NaN;
	const h = v.length >> 1;
	return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
}

/** '4 Dec 2026' (UTC). */
function day(ms) {
	const d = new Date(ms);
	return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** '5 s', '2 min', '1.5 h' for a step in seconds. */
function step(s) {
	if (s < 300) return `${Math.round(s)} s`;
	if (s < 5400) return `${Math.round(s / 60)} min`;
	return `${Math.round((s / 3600) * 10) / 10} h`;
}

/** '6.4 days' or '3.1 h' for a length in seconds. */
function length(s) {
	return s >= 48 * 3600 ? `${Math.round((s / 86400) * 10) / 10} days` : `${Math.round((s / 3600) * 10) / 10} h`;
}

/**
 * The parts of a run's one-line summary, in order (each a short phrase), e.g. ['MN01', '4 Dec 2026, 6.4 days',
 * 'OD at 45°, 90°, 135° every 5 s', 'electrolysis 2.5% then 5%, 120 s on, 120 s off', 'CO₂ sparged 148 times',
 * 'temperature 29.6 °C', '107 log entries'].
 */
export function runSummaryParts(run) {
	if (!run) return [];
	const out = [];
	if (run.unit) out.push(String(run.unit).toUpperCase());
	const series = run.series || {};
	let a = Infinity;
	let b = -Infinity;
	for (const s of Object.values(series)) {
		if (!s || !s.t || !s.t.length) continue;
		a = Math.min(a, s.t[0]);
		b = Math.max(b, s.t[s.t.length - 1]);
	}
	if (Number.isFinite(run.t0Ms) && Number.isFinite(a)) out.push(`${day(run.t0Ms + a * 1000)}, ${length(b - a)}`);
	else if (Number.isFinite(a)) out.push(length(b - a));
	const od = Object.keys(series).filter((k) => /^od\d/.test(k)).sort((p, q) => parseFloat(p.slice(2)) - parseFloat(q.slice(2)));
	if (od.length) {
		const t = series[od[0]].t;
		const gaps = [];
		for (let i = 1; i < t.length && gaps.length < 2000; i++) gaps.push(t[i] - t[i - 1]);
		const every = median(gaps);
		out.push(`OD at ${od.map((k) => `${k.slice(2)}°`).join(', ')}${Number.isFinite(every) && every > 0 ? ` every ${step(every)}` : ''}`);
	} else if (series.od) out.push('OD');
	// Electrolysis: the settings in the order they were first used, and the usual time on and off.
	const settings = [];
	for (const p of (run.periods || []).slice().sort((p, q) => p.t0 - q.t0)) {
		const m = /^el-(\d+(?:\.\d+)?)$/.exec(p && p.kind ? p.kind : '');
		if (m && !settings.includes(m[1])) settings.push(m[1]);
	}
	const el = run.electrolysis || [];
	if (el.length) {
		const on = median(el.slice(0, 2000).map((w) => w[1] - w[0]));
		const off = median(el.slice(1, 2000).map((w, i) => w[0] - el[i][1]));
		let text = 'electrolysis';
		if (settings.length) text += ` ${settings.map((x) => `${x}%`).join(' then ')}`;
		if (Number.isFinite(on) && Number.isFinite(off) && off > 0 && off < 3600) text += `, ${step(on)} on, ${step(off)} off`;
		out.push(text);
	}
	const sp = (run.sparge || []).length;
	if (sp) out.push(`CO₂ sparged ${sp} time${sp === 1 ? '' : 's'}`);
	if (series.temp && series.temp.v && series.temp.v.length) {
		const v = median(Array.from(series.temp.v));
		if (Number.isFinite(v)) out.push(`${Math.round(v * 10) / 10} °C`);
	}
	const n = (run.log || []).length;
	if (n) out.push(`${n} log entr${n === 1 ? 'y' : 'ies'}`);
	return out;
}

/** The whole line: the parts joined with ' · '. */
export function runSummary(run) {
	return runSummaryParts(run).join(' · ');
}
