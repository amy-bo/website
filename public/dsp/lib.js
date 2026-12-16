// amybo.org DSP: small pure helpers shared by the chart page (zoom.js), the write-up page (writeup.js) and the ranking
// (rank.js). No DOM here, so tests/dsp.test.mjs runs them as they are. Loaded as a plain script: window.DSP_LIB.
(function (root) {
	'use strict';

	// ---------- zoom ----------
	// A range is [a, b] in the axis's own units (hours since time zero, or seconds in an OFF window); full is the whole
	// range there is. minSpan stops zooming in further than is useful.
	function clampRange(r, full, minSpan) {
		let a = Math.min(r[0], r[1]), b = Math.max(r[0], r[1]);
		const fs = full[1] - full[0];
		minSpan = Math.min(minSpan || 0, fs);
		if (b - a < minSpan) { const c = (a + b) / 2; a = c - minSpan / 2; b = c + minSpan / 2; }
		if (b - a >= fs) return [full[0], full[1]];
		if (a < full[0]) { b += full[0] - a; a = full[0]; }
		if (b > full[1]) { a -= b - full[1]; b = full[1]; }
		return [a, b];
	}
	function isFull(r, full) {
		if (!r) return true;
		const eps = (full[1] - full[0]) * 1e-6;
		return r[0] <= full[0] + eps && r[1] >= full[1] - eps;
	}
	/** Zoom by factor about the value centre (factor < 1 zooms in, > 1 zooms out); centre stays where it is on screen. */
	function zoomAt(r, full, centre, factor, minSpan) {
		const span = r[1] - r[0];
		const c = centre == null || !isFinite(centre) ? (r[0] + r[1]) / 2 : Math.max(r[0], Math.min(r[1], centre));
		const f = span ? (c - r[0]) / span : 0.5;
		const ns = span * factor;
		return clampRange([c - f * ns, c - f * ns + ns], full, minSpan);
	}
	function panBy(r, full, dv) { return clampRange([r[0] + dv, r[1] + dv], full, 0); }
	/** Two fingers: the values under them when they touched (p0, pixels across the plot of width w) stay under them now (p1). */
	function pinchRange(r0, full, p0, p1, w, minSpan) {
		const span = r0[1] - r0[0], v = (x) => r0[0] + (x / w) * span;
		const va = v(p0[0]), vb = v(p0[1]);
		const d0 = Math.abs(p0[1] - p0[0]), d1 = Math.abs(p1[1] - p1[0]);
		if (d0 < 24 || d1 < 24) { // fingers too close together across the chart: move only
			const m0 = (p0[0] + p0[1]) / 2, m1 = (p1[0] + p1[1]) / 2;
			return panBy(r0, full, ((m0 - m1) / w) * span);
		}
		const ns = ((vb - va) * w) / (p1[1] - p1[0]);
		if (!(ns > 0) || !isFinite(ns)) return r0;
		const a = va - (p1[0] / w) * ns;
		return clampRange([a, a + ns], full, minSpan);
	}
	/** A drag across a chart: null while it is too small to mean anything; 'x' when it is essentially sideways (time only,
	 * shown full height); otherwise 'xy', a box that zooms both axes. */
	function marqueeMode(dx, dy) {
		const ax = Math.abs(dx), ay = Math.abs(dy);
		if (ax < 5 && ay < 5) return null;
		if (ay < 24 || ax >= 3 * ay) return 'x';
		return 'xy';
	}

	// ---------- lists ----------
	function moveItem(list, from, to) {
		const out = list.slice();
		if (from < 0 || from >= out.length) return out;
		to = Math.max(0, Math.min(out.length - 1, to));
		const [x] = out.splice(from, 1);
		out.splice(to, 0, x);
		return out;
	}
	/** Where a dragged item lands: mids are the vertical middles of the other items, in order. */
	function dropIndex(mids, y) { let i = 0; while (i < mids.length && y > mids[i]) i++; return i; }

	// ---------- lighter text ----------
	/** The first n sentences of a paragraph (Markdown source), and the rest. Never splits inside [link text](target). */
	function splitLead(text, n, max) {
		n = n || 2; max = max || 320;
		const s = String(text || '').trim();
		const cuts = [];
		let depth = 0;
		for (let i = 0; i < s.length; i++) {
			const ch = s[i];
			if (ch === '[' || ch === '(') depth++;
			else if ((ch === ']' || ch === ')') && depth > 0) depth--;
			else if (depth === 0 && /[.!?]/.test(ch) && /\s/.test(s[i + 1] || '') && /[A-Z0-9[*“"‘(]/.test(s.slice(i + 1).trimStart()[0] || '')) {
				// Not after a common abbreviation or a single initial ("e.g. ", "Dr. ", "J. Smith").
				const word = s.slice(0, i).split(/\s/).pop();
				if (/^(e\.g|i\.e|etc|vs|Dr|Prof|Fig|No|approx|cf|St|Mr|Mrs|Ms)$/i.test(word) || /^[A-Z]$/.test(word)) continue;
				cuts.push(i + 1);
			}
		}
		if (cuts.length < n) return { lead: s, rest: '' };
		let at = cuts[n - 1];
		if (at > max && cuts[0] <= max) at = cuts.filter((c) => c <= max).pop();
		else if (at > max) at = cuts[0];
		const lead = s.slice(0, at).trim(), rest = s.slice(at).trim();
		return rest.length < 40 ? { lead: s, rest: '' } : { lead, rest };
	}
	/** "**The white floc.** AM001 formed…" → { head: 'The white floc.', rest: 'AM001 formed…' }; null if it has no bold lead. */
	function boldLead(item) {
		const m = /^\*\*([^*]+)\*\*[:.]?\s*([\s\S]*)$/.exec(String(item || '').trim());
		return m ? { head: m[1].trim(), rest: m[2].trim() } : null;
	}

	// ---------- the experiment's own data ----------
	const median = (a) => { const v = a.filter((x) => x != null && isFinite(x)).sort((x, y) => x - y); return v.length ? v[v.length >> 1] : null; };
	function between(ts, vs, a, b) { const out = []; for (let i = 0; i < ts.length; i++) if (ts[i] >= a && ts[i] <= b && vs[i] != null) out.push(vs[i]); return out; }
	/** Log entries that a {{log …}} block asks for. spec: cats (list of category keys; empty = all), from/to (hours since
	 * time zero), has (words that must all appear, any case), max (at most this many, earliest first). */
	function filterLog(log, spec) {
		const cats = spec.cats && spec.cats.length ? new Set(spec.cats) : null;
		const words = String(spec.has || '').toLowerCase().split(/\s+/).filter(Boolean);
		const from = spec.from == null || spec.from === '' ? -Infinity : +spec.from, to = spec.to == null || spec.to === '' ? Infinity : +spec.to;
		const out = (log || []).filter((e) => (!cats || cats.has(e.cat)) && e.t / 3600 >= from && e.t / 3600 <= to && words.every((w) => String(e.msg || '').toLowerCase().includes(w)));
		return spec.max ? out.slice(0, spec.max) : out;
	}
	/** "cats=critical,fault from=0 to=24 has=stirring rpm" ↔ { cats: ['critical','fault'], from: 0, to: 24, has: 'stirring rpm' }. */
	function parseLogSpec(s) {
		const spec = { cats: [], from: null, to: null, has: '' };
		const re = /(cats|from|to|has)=("[^"]*"|\S+)/g;
		let m;
		while ((m = re.exec(String(s || '')))) {
			const v = m[2].replace(/^"|"$/g, '');
			if (m[1] === 'cats') spec.cats = v.split(',').filter((c) => /^[a-z]+$/.test(c));
			else if (m[1] === 'has') spec.has = v.replace(/_/g, ' ');
			else if (v !== '' && isFinite(+v)) spec[m[1]] = +v;
		}
		return spec;
	}
	function logSpecText(spec) {
		const out = [];
		if (spec.cats && spec.cats.length) out.push('cats=' + spec.cats.join(','));
		if (spec.from != null && spec.from !== '') out.push('from=' + (+spec.from));
		if (spec.to != null && spec.to !== '') out.push('to=' + (+spec.to));
		if (spec.has) out.push('has=' + String(spec.has).trim().replace(/[\s"}]+/g, '_'));
		return out.join(' ');
	}
	/** The high-level summary of an experiment from what the Pioreactor itself recorded: no lab notes, no analysis.
	 * D: the experiment's data file; meta: its line in index.json (for the Pioreactor's created time). */
	function summarise(D, meta) {
		const od = D.od || { t: [] }, n = od.t.length, h = (t) => t / 3600;
		const angle = (D.angles || []).includes(45) ? '45' : String((D.angles || [])[0] || '45');
		const t0 = Date.parse(D.t0), at = (t) => new Date(t0 + t * 1000).toISOString();
		const first = n ? od.t[0] : null, last = n ? od.t[n - 1] : null;
		const gaps = []; for (let i = 1; i < Math.min(n, 2000); i++) gaps.push(od.t[i] - od.t[i - 1]);
		const odStart = n ? median(between(od.t, od[angle] || [], first, first + 1800)) : null;
		const odEnd = n ? median(between(od.t, od[angle] || [], last - 1800, last)) : null;
		const temps = (D.temp && D.temp.v) || [];
		const grT = (D.gr && D.gr.t) || [], grV = (D.gr && D.gr.v) || [];
		const grLast = grT.length ? median(between(grT, grV, grT[grT.length - 1] - 3600, grT[grT.length - 1])) : null;
		const el = D.electrolysis || [], powers = [...new Set(el.map((e) => e[2]).filter((p) => p != null))].sort((a, b) => a - b);
		const onLen = median(el.map((e) => e[1] - e[0])), offLen = median(el.slice(1).map((e, i) => e[0] - el[i][1]));
		const sp = D.sparge || [];
		// From the Pioreactor's own log: what people set through it, and what its jobs reported. Lab notes are left out.
		const own = (D.log || []).filter((e) => e.src === 'app' || e.src === 'remote');
		const settings = own.filter((e) => e.cat === 'critical').map((e) => ({ t: e.t, iso: e.iso || at(e.t), msg: e.msg }));
		const jobs = [...new Set(own.filter((e) => e.cat === 'job' && /^Start/.test(e.msg) && e.task).map((e) => e.task))];
		const faults = own.filter((e) => e.cat === 'fault').length;
		const sorted = temps.filter((x) => x != null).sort((a, b) => a - b);
		return {
			name: D.experiment || D.label, label: D.label, unit: String(D.unit || '').toUpperCase(),
			created: meta && meta.created ? meta.created : null,
			firstOD: first != null ? at(first) : null, lastOD: last != null ? at(last) : null,
			hours: first != null ? h(last - first) : 0, readings: n, angles: D.angles || [], every: median(gaps),
			angle, odStart, odEnd, odChange: odStart && odEnd != null ? 100 * (odEnd / odStart - 1) : null,
			tempMedian: median(temps), tempMin: sorted.length ? sorted[Math.floor(sorted.length * 0.01)] : null, tempMax: sorted.length ? sorted[Math.ceil(sorted.length * 0.99) - 1] : null,
			grLast, electrolysis: el.length, powers, onLen, offLen, sparges: sp.length, spargeLen: median(sp.map((s) => s[1] - s[0])),
			settings, jobs, faults, logEntries: (D.log || []).length,
		};
	}

	const L = { clampRange, isFull, zoomAt, panBy, pinchRange, marqueeMode, moveItem, dropIndex, splitLead, boldLead, filterLog, parseLogSpec, logSpecText, summarise, median };
	root.DSP_LIB = L;
})(typeof window !== 'undefined' ? window : globalThis);
