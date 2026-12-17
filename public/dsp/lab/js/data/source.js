// Experiment catalogue and loading: server JSON, simulated examples, and imported CSV runs kept in IndexedDB.

import { toRun } from '../core/series.js';

const API_ECHO = /^\s*(?:[^:]{1,60}:\s*)?(?:GET|POST|PUT|PATCH|DELETE) \/api\//;

/** Log lines that echo a server request ('Mav (remote): POST /api/experiments …') are system messages, not lab actions. */
export function apiEchoesAsSystem(run) {
	if (!run || !Array.isArray(run.log)) return run;
	let moved = 0;
	const from = new Map();
	for (const e of run.log) {
		if (e && e.cat !== 'system' && typeof e.msg === 'string' && API_ECHO.test(e.msg)) {
			from.set(e.cat, (from.get(e.cat) || 0) + 1);
			e.cat = 'system';
			moved++;
		}
	}
	if (!moved || !Array.isArray(run.categories)) return run;
	let cats = run.categories.map((c) => (from.has(c.key) ? { ...c, count: Math.max(0, (c.count || 0) - from.get(c.key)) } : c));
	if (cats.some((c) => c.key === 'system')) cats = cats.map((c) => (c.key === 'system' ? { ...c, count: (c.count || 0) + moved } : c));
	else cats.push({ key: 'system', label: 'System message', priority: 99, count: moved });
	run.categories = cats;
	return run;
}
import { runsFromCsv } from '../core/pioreactor-csv.js';
import { exampleRuns } from './examples.js';

const IMPORT_PREFIX = 'import:';
const SPARK_POINTS = 60;

/** Make a minimal async key-value store held in memory (values are structured-cloned like IndexedDB does). */
export function memoryKv() {
	const m = new Map();
	const copy = (v) => {
		try {
			return structuredClone(v);
		} catch {
			return v;
		}
	};
	return {
		async get(key) {
			return m.has(key) ? copy(m.get(key)) : undefined;
		},
		async set(key, value) {
			m.set(key, copy(value));
		},
		async del(key) {
			m.delete(key);
		},
		async keys() {
			return [...m.keys()];
		},
	};
}

/** Make the async key-value interface on a real IndexedDB database (one object store, opened on first use). */
export function openIdbKv(dbName) {
	let opening = null;
	const open = () => {
		if (!opening) {
			opening = new Promise((resolve, reject) => {
				const req = indexedDB.open(dbName, 1);
				req.onupgradeneeded = () => req.result.createObjectStore('kv');
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => {
					opening = null;
					reject(new Error('Browser storage is not available'));
				};
			});
		}
		return opening;
	};
	const run = async (mode, fn) => {
		const db = await open();
		return new Promise((resolve, reject) => {
			const tx = db.transaction('kv', mode);
			const req = fn(tx.objectStore('kv'));
			tx.oncomplete = () => resolve(req.result);
			tx.onerror = () => reject(new Error('Browser storage failed'));
			tx.onabort = () => reject(new Error('Browser storage failed'));
		});
	};
	return {
		get: (key) => run('readonly', (s) => s.get(key)),
		set: (key, value) => run('readwrite', (s) => s.put(value, key)),
		del: (key) => run('readwrite', (s) => s.delete(key)),
		keys: () => run('readonly', (s) => s.getAllKeys()),
	};
}

/** Median of the finite numbers in a[from, to). */
function medianOf(a, from, to) {
	const xs = [];
	for (let i = from; i < to; i++) if (Number.isFinite(a[i])) xs.push(a[i]);
	if (!xs.length) return NaN;
	xs.sort((p, q) => p - q);
	const h = xs.length >> 1;
	return xs.length % 2 ? xs[h] : (xs[h - 1] + xs[h]) / 2;
}

/** Downsample the first OD series of a run to 60 numbers (median per equal time bin), or null when it has none. */
function sparkOf(run) {
	const s = Object.values(run.series || {}).find((x) => x.kind === 'od');
	if (!s || !s.v.length) return null;
	const n = s.v.length;
	const out = [];
	let last = NaN;
	for (let k = 0; k < SPARK_POINTS; k++) {
		const a = Math.floor((k * n) / SPARK_POINTS);
		const b = Math.max(a + 1, Math.floor(((k + 1) * n) / SPARK_POINTS));
		let m = medianOf(s.v, a, Math.min(b, n));
		if (!Number.isFinite(m)) m = last;
		out.push(m);
		if (Number.isFinite(m)) last = m;
	}
	const first = out.find((x) => Number.isFinite(x));
	return first === undefined ? null : out.map((x) => (Number.isFinite(x) ? x : first));
}

/** Angles present in a run, ascending. */
function anglesOf(run) {
	return Object.values(run.series || {})
		.filter((s) => s.kind === 'od')
		.map((s) => Number(String(s.key).replace(/^od/, '')))
		.filter(Number.isFinite)
		.sort((a, b) => a - b);
}

/** Make a catalogue entry from a loaded run. */
function entryOfRun(run, spark) {
	return {
		id: run.id,
		slug: run.slug,
		label: run.label,
		unit: run.unit,
		origin: run.origin,
		simulated: !!run.simulated,
		t0Ms: run.t0Ms,
		hours: Math.round((run.endS / 3600) * 100) / 100,
		blurb: run.blurb || '',
		angles: anglesOf(run),
		spark,
	};
}

/** A catalogue sparkline: up to 200 finite numbers, else null. */
function cleanSpark(x) {
	if (!Array.isArray(x) || x.length < 2 || x.length > 200) return null;
	return x.every((v) => typeof v === 'number' && Number.isFinite(v)) ? x.slice() : null;
}

/**
 * Create the experiment source; `base` serves index.json and exp/<slug>.json, `idb` is an async key-value store for
 * imports, `extraIndex` an optional second catalogue URL ({ experiments: [...] }, same entry shape; failures ignored).
 * When browser storage fails (private mode), imports are kept in memory for this visit and storage() says 'memory'.
 */
export function createSource({ base = './data/', fetchImpl, idb, extraIndex = null } = {}) {
	const prefix = base.endsWith('/') ? base : base + '/';
	const doFetch = (...a) => (fetchImpl || globalThis.fetch)(...a);
	const kv = idb || memoryKv();
	const cache = new Map();
	const sparks = new Map();
	const pending = new Map();
	const memImports = new Map();
	let storageState = 'ok';
	let examples = null;

	/** Return the example runs, made once. */
	const getExamples = () => {
		if (!examples) examples = new Map(exampleRuns().map((r) => [r.id, r]));
		return examples;
	};

	/** Remember a loaded run and its sparkline. */
	const remember = (run) => {
		cache.set(run.id, run);
		sparks.set(run.id, sparkOf(run));
		return run;
	};

	/** Fetch JSON from the server or throw a short Error. */
	const getJson = async (path, what, absolute = false) => {
		let res;
		try {
			res = await doFetch(absolute ? path : prefix + path);
		} catch {
			throw new Error(`Could not reach the server for ${what}`);
		}
		if (!res.ok) throw new Error(`Could not load ${what} (${res.status})`);
		try {
			return await res.json();
		} catch {
			throw new Error(`The data for ${what} is not readable`);
		}
	};

	/** Load one run now (no cache check). */
	const loadNow = async (id) => {
		if (typeof id !== 'string') throw new Error('Unknown experiment');
		if (id.startsWith('example/')) {
			const r = getExamples().get(id);
			if (!r) throw new Error('Unknown example');
			return remember(r);
		}
		if (id.startsWith('import/')) {
			if (memImports.has(id)) return remember(memImports.get(id));
			let stored = null;
			try {
				stored = await kv.get(IMPORT_PREFIX + id);
			} catch {
				storageState = 'memory';
			}
			if (!stored) throw new Error('That imported experiment is no longer stored in this browser');
			return remember(stored);
		}
		const slug = id.includes('/') ? id.slice(id.indexOf('/') + 1) : '';
		if (!slug) throw new Error('Unknown experiment');
		const json = await getJson(`exp/${encodeURIComponent(slug)}.json`, slug);
		return remember(apiEchoesAsSystem(toRun(json, { origin: 'amybo' })));
	};

	return {
		/** List server experiments, examples and imports (the server list is skipped when it cannot be read). */
		async catalogue() {
			const out = [];
			const seen = new Set();
			const addIndex = (idx) => {
				for (const e of idx && Array.isArray(idx.experiments) ? idx.experiments : []) {
					if (!e || typeof e.slug !== 'string' || !e.slug) continue;
					// An entry may name its own unit (several Pioreactors in one catalogue); else the catalogue's.
					const unit = String(e.unit || idx.unit || 'amybo');
					const id = `${unit}/${e.slug}`;
					if (seen.has(id)) continue;
					seen.add(id);
					const t0 = Date.parse(e.t0);
					out.push({
						id,
						slug: e.slug,
						label: String(e.label || e.experiment || e.slug),
						unit,
						origin: 'amybo',
						simulated: false,
						t0Ms: Number.isFinite(t0) ? t0 : null,
						hours: Number(e.hours) || 0,
						blurb: typeof e.blurb === 'string' ? e.blurb : '',
						angles: Array.isArray(e.angles) ? e.angles : [],
						spark: sparks.get(id) || cleanSpark(e.spark),
					});
				}
			};
			try {
				addIndex(await getJson('index.json', 'the experiment list'));
			} catch {
				// Examples and imports stay usable when the server list cannot be read.
			}
			if (extraIndex) {
				try {
					addIndex(await getJson(extraIndex, 'more experiments', true));
				} catch {
					// Optional list.
				}
			}
			for (const r of getExamples().values()) out.push(entryOfRun(r, sparks.has(r.id) ? sparks.get(r.id) : sparkOf(r)));
			const ids = new Set(memImports.keys());
			try {
				for (const key of await kv.keys()) {
					if (typeof key === 'string' && key.startsWith(IMPORT_PREFIX)) ids.add(key.slice(IMPORT_PREFIX.length));
				}
			} catch {
				storageState = 'memory';
			}
			for (const id of ids) {
				let run = cache.get(id) || memImports.get(id);
				if (!run) {
					try {
						const stored = await kv.get(IMPORT_PREFIX + id);
						if (stored) run = remember(stored);
					} catch {
						storageState = 'memory';
					}
				}
				if (run) out.push(entryOfRun(run, sparks.get(id) || sparkOf(run)));
			}
			return out;
		},

		/** 'ok' while browser storage works, 'memory' once it failed (imports then last for this visit only). */
		storage: () => storageState,

		/** Load one run by id (cached in memory; concurrent calls share one request). */
		load(id) {
			if (cache.has(id)) return Promise.resolve(cache.get(id));
			if (pending.has(id)) return pending.get(id);
			const p = loadNow(id).finally(() => pending.delete(id));
			pending.set(id, p);
			return p;
		},
		/** Read CSV files, turn them into runs, keep them in storage and return them. */
		async importFiles(files) {
			const list = Array.from(files || []);
			const texts = [];
			for (const f of list) {
				let text;
				try {
					text = await f.text();
				} catch {
					throw new Error(`Could not read ${f.name || 'a file'}`);
				}
				texts.push({ name: f.name || '', text });
			}
			let runs;
			try {
				runs = runsFromCsv(texts);
			} catch (e) {
				throw new Error(e && e.message ? e.message : 'Those files are not Pioreactor exports');
			}
			if (!runs || !runs.length) throw new Error('No Pioreactor data found in those files');
			for (const r of runs) {
				try {
					await kv.set(IMPORT_PREFIX + r.id, r);
				} catch {
					// Private mode or storage full: keep it for this visit.
					storageState = 'memory';
					memImports.set(r.id, r);
				}
				remember(r);
			}
			return runs;
		},

		/** Forget an imported run. */
		async removeImport(id) {
			memImports.delete(id);
			try {
				await kv.del(IMPORT_PREFIX + id);
			} catch {
				storageState = 'memory';
			}
			cache.delete(id);
			sparks.delete(id);
		},
	};
}
