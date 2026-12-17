// Where the Lab runs: 'local' (the static prototype, ./data/, reports in this browser) or 'api' (amybo.org/DSP/reports:
// the server puts <base href="/dsp/lab/"> and window.DSP_LAB = { mode: 'api', name } in place of <!--DSP_LAB-->).
// makeConfig is pure given a global object and a location, so it can be tested; `config` is the page's own.

const RUN_ID = /^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_.-]{1,120}$/;
const MAX_ADD = 8;

/** The run ids of an `add=` value ('mn01/glas26dec,mn01/demo'), cleaned: known shape, no repeats, at most 8. */
export function parseAdd(value) {
	const out = [];
	for (const part of String(value || '').split(',')) {
		const id = part.trim();
		if (RUN_ID.test(id) && !out.includes(id) && out.length < MAX_ADD) out.push(id);
	}
	return out;
}

/** The config for a global (reads .DSP_LAB) and a location ({ pathname, search, hash }). */
export function makeConfig(g = {}, loc = { pathname: '/', search: '', hash: '' }) {
	const boot = g && g.DSP_LAB && typeof g.DSP_LAB === 'object' ? g.DSP_LAB : null;
	const api = !!boot && boot.mode === 'api';
	const bootName = boot && typeof boot.name === 'string' && boot.name ? boot.name : null;
	const pathname = () => String((loc && loc.pathname) || '/');
	const params = () => new URLSearchParams(String((loc && loc.search) || ''));

	/** The address of a saved report (or of no report when name is null). */
	const reportUrl = (name) => {
		if (api) return name ? `/DSP/reports/${encodeURIComponent(name)}` : '/DSP/reports';
		return name ? `${pathname()}?name=${encodeURIComponent(name)}` : pathname();
	};

	/** The saved-report name in the current address, or null. */
	const nameInUrl = () => {
		if (api) {
			const m = /\/dsp\/reports\/([^/?#]+)\/?$/i.exec(pathname());
			if (m) {
				try {
					return decodeURIComponent(m[1]);
				} catch {
					return bootName;
				}
			}
			return bootName;
		}
		return params().get('name');
	};

	/** Run ids asked for with ?add= (a new report holding them). */
	const addInUrl = () => parseAdd(params().get('add'));

	/** The current address without ?add= (other parameters and the hash kept). */
	const urlWithoutAdd = () => {
		const p = params();
		p.delete('add');
		const q = p.toString();
		return `${pathname()}${q ? '?' + q : ''}${String((loc && loc.hash) || '')}`;
	};

	return {
		mode: api ? 'api' : 'local',
		dataBase: api ? '/api/dsp/data/' : './data/',
		extraIndex: api ? '/api/dsp/lab/index.json' : null,
		apiBase: '/api/dsp/lab/',
		meUrl: '/api/dsp/me',
		nameUrl: '/api/dsp/name',
		homeUrl: api ? '/DSP/' : null,
		// The logo goes to the experiment chooser: a new, empty report.
		reportsHome: api ? '/DSP/reports?new' : '?new',
		reportUrl,
		nameInUrl,
		addInUrl,
		urlWithoutAdd,
	};
}

/** This page's config. */
export const config = makeConfig(globalThis, globalThis.location);
