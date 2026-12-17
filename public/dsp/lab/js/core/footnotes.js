// References (endnotes) in Text sections, in the AMYBO forum's syntax (Discourse's footnote plugin, markdown-it-footnote):
//   a reference  claude[^opus]     its text, on a line of its own anywhere in the report  [^opus]: Anthropic, 2026.
//   an inline note  ^[the note's text]
// Numbers run 1, 2, 3... across the whole report in reading order; using the same reference again ([^opus] twice)
// gives the same number and the same endnote.

import { parseInline } from './note-md.js';
import { childrenOf } from './report.js';

/** A reference's text line: [^label]: text. */
export const DEF_RE = /^\[\^([^\]\s]{1,60})\]:[ \t]*(.*)$/;

/** Split a note into its shown text and its reference definitions ([label, text] pairs). */
export function splitDefs(md) {
	const body = [];
	const defs = [];
	for (const line of String(md || '').replace(/\r\n?/g, '\n').split('\n')) {
		const m = DEF_RE.exec(line.trim());
		if (m) defs.push([m[1], m[2].trim()]);
		else body.push(line);
	}
	return { body: body.join('\n'), defs };
}

function walk(tokens, fn) {
	for (const t of tokens) {
		if (t.type === 'fnref' || t.type === 'fninline') fn(t);
		else if (t.children) walk(t.children, fn);
	}
}

/** The key that makes two references the same endnote. */
export function noteKey(tok) {
	return tok.type === 'fnref' ? `L:${tok.label}` : `I:${tok.text.trim()}`;
}

/**
 * Number every reference in a list of notes (markdown, in reading order).
 * Returns { num: Map(key -> n), list: [{ n, key, label, text, missing }] }; text is null for a reference with no definition.
 */
export function numberNotes(mds) {
	const defs = new Map();
	const bodies = mds.map((md) => {
		const { body, defs: d } = splitDefs(md);
		for (const [l, t] of d) if (!defs.has(l)) defs.set(l, t);
		return body;
	});
	const num = new Map();
	const list = [];
	for (const body of bodies) {
		for (const line of body.split('\n')) {
			walk(parseInline(line), (t) => {
				const key = noteKey(t);
				if (num.has(key)) return;
				const n = list.length + 1;
				num.set(key, n);
				const text = t.type === 'fnref' ? (defs.has(t.label) ? defs.get(t.label) : null) : t.text.trim();
				list.push({ n, key, label: t.type === 'fnref' ? t.label : null, text, missing: text === null });
			});
		}
	}
	return { num, list };
}

/** Every Text section's markdown, in the order a reader meets them (sections nest). */
export function notesInOrder(report) {
	const out = [];
	const visit = (parent) => {
		for (const b of childrenOf(report, parent)) {
			if (b.type === 'note') out.push(b.md || '');
			if (b.type === 'section') visit(b.id);
		}
	};
	visit(null);
	return out;
}
