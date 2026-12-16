// Zoom maths, copied from public/dsp/lib.js (the same functions as an ES module). Keep in step with that file.
// ---------- zoom ----------
// A range is [a, b] in the axis's own units (hours since time zero, or seconds in an OFF window); full is the whole
// range there is. minSpan stops zooming in further than is useful.
export function clampRange(r, full, minSpan) {
	let a = Math.min(r[0], r[1]), b = Math.max(r[0], r[1]);
	const fs = full[1] - full[0];
	minSpan = Math.min(minSpan || 0, fs);
	if (b - a < minSpan) { const c = (a + b) / 2; a = c - minSpan / 2; b = c + minSpan / 2; }
	if (b - a >= fs) return [full[0], full[1]];
	if (a < full[0]) { b += full[0] - a; a = full[0]; }
	if (b > full[1]) { a -= b - full[1]; b = full[1]; }
	return [a, b];
}
export function isFull(r, full) {
	if (!r) return true;
	const eps = (full[1] - full[0]) * 1e-6;
	return r[0] <= full[0] + eps && r[1] >= full[1] - eps;
}
/** Zoom by factor about the value centre (factor < 1 zooms in, > 1 zooms out); centre stays where it is on screen. */
export function zoomAt(r, full, centre, factor, minSpan) {
	const span = r[1] - r[0];
	const c = centre == null || !isFinite(centre) ? (r[0] + r[1]) / 2 : Math.max(r[0], Math.min(r[1], centre));
	const f = span ? (c - r[0]) / span : 0.5;
	const ns = span * factor;
	return clampRange([c - f * ns, c - f * ns + ns], full, minSpan);
}
export function panBy(r, full, dv) { return clampRange([r[0] + dv, r[1] + dv], full, 0); }
/** Two fingers: the values under them when they touched (p0, pixels across the plot of width w) stay under them now (p1). */
export function pinchRange(r0, full, p0, p1, w, minSpan) {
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
export function marqueeMode(dx, dy) {
	const ax = Math.abs(dx), ay = Math.abs(dy);
	if (ax < 5 && ay < 5) return null;
	if (ay < 24 || ax >= 3 * ay) return 'x';
	return 'xy';
}

