// Block registry. Each block type registers itself here; the app frames every block (chrome menu: Duplicate, Move up,
// Move down, Remove) and calls create/update/destroy. Unknown types render a quiet placeholder.
//
// ---------------------------------------------------------------------------------------------------------------
// registerBlock(type, def)
//   def = { label: 'Numbers', icon: 'numbers', create(ctx, block) -> view }
//   view = { el: HTMLElement, update(block), destroy(), menuItems?() -> MenuItem[], focus?() }
//     - el is placed inside <section class="block"> by the app. Leave 48 px free at the top right of the first row
//       (the app puts the block's "⋯" chrome button there). Use ctx.ui.header() for a matching title row.
//     - update(block) is called after every committed report change (diff inside the block; it is cheap to ignore).
//     - menuItems() returns items shown first in the block's "⋯" menu (see widgets.menu for the item shape).
//   blockTypes() -> [{ type, label, icon, registered }]   (the five spec types, in "+" bar order)
//   getBlock(type) -> def | null
//
// UNITS. Inside the UI every time on the shared x axis is ALIGNED SECONDS ("xS"): seconds since each run's time zero
// (align 'start'), since its match crossing (align 'match'), or epoch seconds (align 'clock'). This is the unit of
// series.alignOffsetS. Only report.x is stored in report units (hours, or epoch ms for clock); the one conversion
// lives in app.js (ctx.units.toReport / fromReport).
//
// ctx (one object for every block; a block gets its own copy whose ctx.on subscriptions end when it is destroyed)
//   State
//     ctx.report() -> Report                      current committed report
//     ctx.runs() -> Map<runId, Run>               loaded runs (keyed by the report's run id)
//     ctx.run(runId) -> Run | null
//     ctx.media() -> Media[]                      ctx.setMedia(list) replaces it and emits 'media'
//     ctx.cursorX() -> xS | null                  ctx.hoverRun() -> runId | null
//     ctx.view() -> [aS, bS]                      visible x range (live during gestures)
//     ctx.fullRange() -> [aS, bS]                 everything the visible runs cover
//     ctx.isZoomed() -> boolean
//     ctx.me, ctx.mode ('local' | 'api')
//   Edits
//     ctx.commit(report, { history = true })      the only way to change the report (undo/redo + autosave)
//     ctx.patchBlock(blockId, patch)              commit(report.patchBlock(...))
//     ctx.insertBlock(type, patch, afterBlockId?) adds a new block (after the given one, else at the end); returns id
//     ctx.setCursor(xS | null, origin)            origin: a string such as 'chart:<uid>', 'timeline', 'log', 'media'
//     ctx.setRange([aS, bS] | null, { live })     live = during a gesture (no commit); null = everything
//     ctx.setHoverRun(runId | null)
//     ctx.setEventCats(keys[])                    the page's log filter (event lane); ctx.eventCats() -> keys[]
//   Runs and time
//     ctx.visibleRuns() -> [{ ref: RunRef, run: Run, offsetS: number, dimmed: boolean, reason: string | null }]
//          loaded, not hidden, legend order. offsetS = seconds to ADD to run t; dimmed when match mode cannot align it.
//     ctx.offsetS(runId) -> number | null          ctx.xOf(runId, tS) -> xS | null
//     ctx.colourOf(runId, alpha = 1) -> 'rgb(...)' resolved for the current theme (canvas-safe)
//     ctx.colourVar(runId) -> 'var(--s3)'          for CSS
//     ctx.nameOf(runId) -> string                  display name (override, else run label)
//     ctx.shortName(runId) -> string               name less the part every run shares ("leader", "worker1")
//     ctx.matchLevel() -> number | null            effective level for align 'match' (auto when report.matchLevel null)
//     ctx.units.toReport([aS, bS]) / fromReport(report.x) ; ctx.units.toReportX(xS) / fromReportX(x)
//   Formatting (ctx.fmt)
//     x(xS) -> '22.5 h' | '4 Dec 14:32'   xLong(xS) -> '22 h 30 min' (+ clock date)   num(v, sig = 3) -> '0.123'
//     clock(ms) -> '4 Dec 14:32'          hours(h) -> '1.5 h'   axisTitle() -> 'Hours since inoculation'
//   Media and lanes
//     ctx.openMedia(mediaId)                      emits 'media:open' { id } (the viewer listens)
//     ctx.lanes.register(name, laneDef)           lanes drawn under every plot, aligned to its x axis (see chart.js):
//          laneDef = { order = 50, height = 28, label, visible(view) -> boolean,
//                      create(el, view) -> { update(view), destroy() } }
//          view    = { x0, x1 /* aligned s */, widthPx, xToPx(xS), pxToX(px), runs /* visibleRuns of that plot */,
//                      block, chartId, ctx }
//     ctx.measure.setRenderer(fn)                 fill the measure card: fn(el, { aS, bS, lines, block, ctx }) ;
//          lines = [{ runId, key, name, colour, offsetS, t: Float64Array (run s), v: Float64Array (transformed), raw: Float64Array }].
//          Without a renderer the chart shows change and slope per hour computed locally.
//   UI helpers
//     ctx.h (DOM helper), ctx.widgets (widgets.js module), ctx.toast(text, opts), ctx.announce(text) (polite, throttled)
//     ctx.ui.header(block, { title, placeholder, controls: [el] }) -> el   (h2 title, editable, + controls row)
//     ctx.showReadout({ head, rows: [{ colour, dash, name, value }] } | null)   phone cursor bar above the timeline
//     ctx.on(name, fn) -> off ; ctx.emit(name, payload)
//     ctx.store, ctx.source
//
// Bus events (payloads)
//   'report'     { report, prev }                  after every commit, undo or redo
//   'runs'       Map<runId, Run>                   a run finished loading (or was dropped)
//   'media'      Media[]
//   'cursor'     { x: xS | null, origin }
//   'range'      { x: [aS, bS] | null, live: boolean }
//   'hoverRun'   runId | null
//   'theme'      { dark: boolean }                 re-read colours (ctx.colourOf) and redraw
//   'eventCats'  keys[]
//   'measure'    { aS, bS, a, b /* hours in aligned x; epoch hours in clock mode */, blockId }
//   'fit:show'   { runId, fit: { t0S, t1S, mu /* per hour */ } | null, key? /* series key */, blockId? }   temporary growth-fit overlay
//   'log:focus'  { runId, entry, index }           an event marker was clicked (log block scrolls to it)
//   'media:open' { id }
//   'matchGuide' { level | null }                 dashed guide on OD charts while the match field is focused
//   'save:request' {} ; 'share:request' {}        top bar buttons (save.js implements them)
//   'status'     string                            top bar saved-state text (save.js may emit)
// ---------------------------------------------------------------------------------------------------------------

import { h } from '../widgets.js';

const TYPES = [
	{ type: 'chart', label: 'Chart', icon: 'chart' },
	{ type: 'stats', label: 'Statistics', icon: 'numbers' },
	{ type: 'log', label: 'Log', icon: 'log' },
	{ type: 'media', label: 'Photos and video', icon: 'media' },
	{ type: 'note', label: 'Text', icon: 'note' },
	{ type: 'section', label: 'Section', icon: 'section' },
	{ type: 'links', label: 'Links', icon: 'link' },
	{ type: 'model', label: '3D model', icon: 'cube' },
];

// What the [+] section chooser offers, in this order: each is a block type and a starting patch.
const CHOOSER = [
	{ key: 'chart', type: 'chart', label: 'Chart', icon: 'chart' },
	{ key: 'table', type: 'chart', label: 'Table', icon: 'table', patch: { asTable: true } },
	{ key: 'photo', type: 'media', label: 'Photo', icon: 'media', patch: { kind: 'image' } },
	{ key: 'video', type: 'media', label: 'Video', icon: 'video', patch: { kind: 'video' } },
	{ key: 'model', type: 'model', label: '3D model', icon: 'cube' },
	{ key: 'stats', type: 'stats', label: 'Statistics', icon: 'numbers' },
	{ key: 'text', type: 'note', label: 'Text', icon: 'note' },
	{ key: 'log', type: 'log', label: 'Log', icon: 'log' },
	{ key: 'section', type: 'section', label: 'Section (holds other sections)', icon: 'section' },
	{ key: 'other', type: 'note', label: 'Other…', icon: 'more', patch: { md: 'Other: say here what you would like this section to show, and we will add the type.' } },
];

/** The [+] chooser's items: { key, type, label, icon, patch }. */
export function chooserItems() {
	return CHOOSER.map((c) => ({ ...c, patch: { ...(c.patch || {}) } }));
}

const registry = new Map();

/** Register a block type: def = { label, icon, create(ctx, block) -> { el, update(block), destroy(), menuItems? } }. */
export function registerBlock(type, def) {
	if (!def || typeof def.create !== 'function') throw new Error('registerBlock needs create()');
	registry.set(type, def);
}

/** The registered definition of a type, or null. */
export function getBlock(type) {
	return registry.get(type) || null;
}

/** The five block types in "+" bar order, with their registration state. */
export function blockTypes() {
	return TYPES.map((t) => {
		const d = registry.get(t.type);
		return { type: t.type, label: (d && d.label) || t.label, icon: (d && d.icon) || t.icon, registered: !!d };
	});
}

/** Make the view for a block, or a quiet placeholder for a type nobody has registered yet. */
export function createBlockView(ctx, block) {
	const def = registry.get(block.type);
	if (def) return def.create(ctx, block);
	const meta = TYPES.find((t) => t.type === block.type);
	const el = h('div', { class: 'block-placeholder' }, h('h2', { class: 'block-title' }, `${meta ? meta.label : block.type} (coming)`));
	return { el, update() {}, destroy() {} };
}

// Block modules to load at start. Block authors: add your file name here (without .js) when your module lands; a
// module registers itself with registerBlock() when imported. Listing a file that does not exist breaks the page.
export const BLOCK_MODULES = ['chart', 'stats', 'log', 'note', 'media', 'section', 'links', 'model'];

/** Import every listed block module; a failing optional module is reported and left as a placeholder. */
export async function loadBlockModules() {
	await Promise.all(BLOCK_MODULES.map((n) => import(`./${n}.js`).catch((e) => {
		if (n === 'chart') throw e;
		console.warn(`Block module ${n} failed to load`, e);
	})));
}
