// Which log entries a chart draws as vertical lines: the Log lane's pills toggle them (per chart); hovering a line
// shows its entry in the chart's tooltip. View state only: not saved, not an undo step.

const shown = new Map(); // chartId -> Set of entry keys
const listeners = new Set();

/** A log entry's key within a report: run, time and the start of its message. */
export function entryKey(runId, entry) {
	return `${runId}|${entry.t}|${String(entry.msg || '').slice(0, 40)}`;
}

/** The keys a chart shows (a live Set; do not change it). */
export function shownFor(chartId) {
	return shown.get(chartId) || new Set();
}

/** Turn a group of entries on (when any is off) or off (when all are on); tells every listener. */
export function toggle(chartId, keys) {
	const set = shown.get(chartId) || new Set();
	const allOn = keys.length > 0 && keys.every((k) => set.has(k));
	for (const k of keys) {
		if (allOn) set.delete(k);
		else set.add(k);
	}
	shown.set(chartId, set);
	for (const fn of listeners) fn(chartId);
	return !allOn;
}

/** Forget a chart (when it is destroyed). */
export function forget(chartId) {
	shown.delete(chartId);
}

/** Be told when a chart's shown lines change; returns an unsubscribe function. */
export function onChange(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}
