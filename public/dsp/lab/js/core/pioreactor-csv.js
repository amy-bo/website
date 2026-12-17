// Pure importer for Pioreactor "Export data" CSV files. Column names follow research/pioreactor-data.md section 1.4
// (od_readings, growth_rates, temperature_readings, logs); columns are matched by name, so the old 2023 layout
// (timestamp_localtime first, no hours column) and the current one both work. `timestamp` (UTC) is always used,
// never `timestamp_localtime`.

import { metricLabel } from './series.js';

const SYSTEM_CATEGORY = { key: 'system', label: 'System message', priority: 6 };

/** Parses RFC 4180 CSV (quoted fields, doubled quotes, embedded commas and newlines, LF/CRLF/CR) into header and rows. */
export function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	let i = 0;
	if (text.charCodeAt(0) === 0xfeff) i = 1;
	const endField = () => {
		row.push(field);
		field = '';
	};
	const endRow = () => {
		endField();
		if (row.length > 1 || row[0] !== '') rows.push(row);
		row = [];
	};
	for (; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (c !== '"') field += c;
			else if (text[i + 1] === '"') {
				field += '"';
				i++;
			} else quoted = false;
		} else if (c === '"' && field === '') quoted = true;
		else if (c === ',') endField();
		else if (c === '\n' || c === '\r') {
			if (c === '\r' && text[i + 1] === '\n') i++;
			endRow();
		} else field += c;
	}
	if (field !== '' || row.length) endRow();
	const header = rows.length ? rows[0].map((h) => h.trim()) : [];
	return { header, rows: rows.slice(1) };
}

function columns(header) {
	const lower = header.map((h) => h.trim().toLowerCase());
	return (name) => lower.indexOf(name);
}

/** Classifies a header row as 'od', 'growth', 'temp', 'logs' or 'unknown' (for example normalised or experiment tables). */
export function detectDataset(header) {
	const col = columns(header);
	// od_readings has an angle; od_readings_fused has neither angle nor channel. raw_od_readings (channel only) and the
	// wide activity-data tables (od_reading beside normalized_od_reading) are not importable as one OD series.
	if (col('od_reading') >= 0) {
		const wide = col('normalized_od_reading') >= 0;
		return !wide && (col('angle') >= 0 || col('channel') < 0) ? 'od' : 'unknown';
	}
	if (col('rate') >= 0) return 'growth';
	if (col('temperature_c') >= 0) return 'temp';
	if (col('message') >= 0) return 'logs';
	return 'unknown';
}

function parseTime(s) {
	if (!s) return NaN;
	let iso = s.trim().replace(' ', 'T');
	if (!/(Z|[+-]\d\d:?\d\d)$/i.test(iso)) iso += 'Z';
	return Date.parse(iso);
}

function hash(text) {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, '0');
}

function slugOf(text) {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'import';
}

const REQUIRED = {
	od: ['timestamp', 'od_reading'],
	growth: ['timestamp', 'rate'],
	temp: ['timestamp', 'temperature_c'],
	logs: ['timestamp', 'message'],
};

/** Builds one imported Run per experiment and unit pair found across the files; t0 is the first reading. */
export function runsFromCsv(files) {
	const groups = new Map();
	const group = (experiment, unit) => {
		const id = `${experiment}\u0000${unit}`;
		if (!groups.has(id)) groups.set(id, { experiment, unit, points: {}, logs: [], files: new Set() });
		return groups.get(id);
	};
	let recognised = 0;
	const seen = [];
	for (const file of files) {
		const { header, rows } = parseCsv(file.text);
		const kind = detectDataset(header);
		seen.push(`${file.name} (${header.join(', ') || 'empty'})`);
		if (kind === 'unknown') continue;
		recognised++;
		const col = columns(header);
		const missing = REQUIRED[kind].filter((c) => col(c) < 0);
		if (missing.length) {
			throw new Error(`${file.name}: missing column${missing.length > 1 ? 's' : ''} ${missing.map((c) => `"${c}"`).join(', ')}. Found: ${header.join(', ')}.`);
		}
		const ti = col('timestamp');
		const ei = col('experiment');
		const ui = col('pioreactor_unit');
		const vi = col({ od: 'od_reading', growth: 'rate', temp: 'temperature_c', logs: 'message' }[kind]);
		const ai = col('angle');
		const li = col('level');
		const ki = col('task');
		const si = col('source');
		for (const r of rows) {
			// Short rows (a cut-off file) read missing cells as ''.
			const cell = (i) => (i >= 0 ? String(r[i] ?? '') : '');
			const ms = parseTime(cell(ti));
			if (!Number.isFinite(ms)) continue;
			const g = group((ei >= 0 && r[ei]) || 'Imported data', (ui >= 0 && r[ui]) || 'unit');
			g.files.add(file.name);
			if (kind === 'logs') {
				g.logs.push({
					ms,
					level: cell(li).toUpperCase(),
					msg: cell(vi),
					task: cell(ki),
					src: cell(si) || g.unit,
				});
				continue;
			}
			const x = r[vi] === '' || r[vi] === undefined ? NaN : Number(r[vi]);
			if (!Number.isFinite(x)) continue;
			let key = kind === 'od' ? 'od' : kind === 'growth' ? 'gr' : 'temp';
			if (kind === 'od' && ai >= 0 && Number.isFinite(Number(r[ai])) && r[ai] !== '') key = `od${Number(r[ai])}`;
			(g.points[key] || (g.points[key] = [])).push([ms, x]);
		}
	}
	if (!recognised) {
		throw new Error(`No Pioreactor OD, growth rate, temperature or log columns found. Files read: ${seen.join('; ') || 'none'}.`);
	}
	const list = [...groups.values()];
	const unitsOf = new Map();
	for (const g of list) unitsOf.set(g.experiment, (unitsOf.get(g.experiment) || 0) + 1);
	const runs = [];
	for (const g of list) {
		const times = [];
		for (const pts of Object.values(g.points)) for (const p of pts) times.push(p[0]);
		if (!times.length) for (const l of g.logs) times.push(l.ms);
		if (!times.length) continue;
		let t0Ms = Infinity;
		for (const x of times) if (x < t0Ms) t0Ms = x;
		let endS = 0;
		const series = {};
		for (const [key, pts] of Object.entries(g.points)) {
			pts.sort((p, q) => p[0] - q[0]);
			const t = new Float64Array(pts.length);
			const v = new Float64Array(pts.length);
			pts.forEach((p, i) => {
				t[i] = (p[0] - t0Ms) / 1000;
				v[i] = p[1];
			});
			const { label, unit } = metricLabel(key);
			series[key] = { key, kind: key === 'gr' || key === 'temp' ? key : 'od', label, unit, t, v };
			endS = Math.max(endS, t[t.length - 1]);
		}
		g.logs.sort((p, q) => p.ms - q.ms);
		const log = g.logs.map((l) => ({
			t: (l.ms - t0Ms) / 1000,
			iso: new Date(l.ms).toISOString(),
			cat: SYSTEM_CATEGORY.key,
			level: l.level,
			msg: l.msg,
			src: l.src,
			task: l.task,
		}));
		if (log.length) endS = Math.max(endS, log[log.length - 1].t);
		const slug = slugOf(unitsOf.get(g.experiment) > 1 ? `${g.experiment} ${g.unit}` : g.experiment);
		runs.push({
			id: `import/${hash(`${g.experiment}|${g.unit}|${t0Ms}`)}`,
			slug,
			label: unitsOf.get(g.experiment) > 1 ? `${g.experiment} (${g.unit})` : g.experiment,
			unit: g.unit,
			blurb: `Imported from ${[...g.files].join(', ')}.`,
			origin: 'import',
			simulated: false,
			t0Ms,
			t0What: 'first reading',
			endS,
			series,
			log,
			categories: log.length ? [{ ...SYSTEM_CATEGORY, count: log.length }] : [],
			periods: [],
			sparge: [],
		});
	}
	return runs;
}
