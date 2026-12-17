// Lane registry: thin strips drawn under every plot and aligned to its x axis (event lane here; media lane later).
//
// register(name, def)  def = { order = 50, height = 28, label, visible(view) -> boolean,
//                              create(el, view) -> { update(view), destroy() } }
// view = { x0, x1 (aligned s), widthPx, xToPx(xS), pxToX(px), runs (visibleRuns of that plot), block, chartId, ctx }
// Charts call lanesFor(view) to know which lanes to show; a lane whose visible() is false is not created.

const lanes = new Map();
const listeners = new Set();

/** Register (or replace) a lane; every chart rebuilds its lanes. */
export function register(name, def) {
	if (!def || typeof def.create !== 'function') throw new Error('lane needs create()');
	lanes.set(name, { order: 50, height: 28, visible: () => true, ...def, name });
	for (const fn of listeners) fn();
}

/** Remove a lane. */
export function unregister(name) {
	lanes.delete(name);
	for (const fn of listeners) fn();
}

/** The lanes to draw for a view, in order. */
export function lanesFor(view) {
	return [...lanes.values()].filter((l) => {
		try {
			return l.visible(view);
		} catch {
			return false;
		}
	}).sort((a, b) => a.order - b.order);
}

/** Be told when the set of lanes changes; returns an unsubscribe function. */
export function onLanesChanged(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}
