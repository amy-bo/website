// Note block: a plain textarea that reads as paragraphs. Supports **bold**, *italic*, [links](https://…), line
// breaks and references ([^name] with [^name]: text, or ^[inline]; numbered across the report as endnotes), built from DOM nodes (never innerHTML). Click or Enter to edit; blur or Ctrl+Enter keeps, Escape reverts.

import { registerBlock } from './index.js';
import { h, clear, popover, closePopover } from '../widgets.js';
import { config } from '../../config.js';
import { parseInline } from '../../core/note-md.js';
import { numberNotes, notesInOrder, noteKey, DEF_RE } from '../../core/footnotes.js';

registerBlock('note', { label: 'Note', icon: 'note', create });

/** DOM nodes (and strings) for one paragraph line, built from parseInline tokens. */
export function inline(text, notes = null) {
	return toNodes(parseInline(text), notes);
}

/** Jump to an element by id, without touching the address (the page uses it for the report). */
export function jumpTo(id) {
	const el = document.getElementById(id);
	if (!el) return;
	el.scrollIntoView({ behavior: 'smooth', block: 'center' });
	el.classList.add('is-flash');
	setTimeout(() => el.classList.remove('is-flash'), 1400);
}

function toNodes(tokens, notes) {
	return tokens.map((t) => {
		if (t.type === 'text') return t.text;
		if (t.type === 'fnref' || t.type === 'fninline') {
			const n = notes && notes.num.get(noteKey(t));
			if (!n) return t.type === 'fnref' ? `[^${t.label}]` : '';
			const item = notes.list[n - 1];
			return h('sup', { class: 'fn-ref' }, h('a', { href: `#dsp-fn-${n}`, dataset: { n: String(n) }, title: item.missing ? `No text for [^${item.label}] yet` : item.text.slice(0, 200),
				onclick: (e) => { e.preventDefault(); e.stopPropagation(); jumpTo(`dsp-fn-${n}`); } }, String(n)));
		}
		if (t.type === 'link') return h('a', { href: t.href, target: '_blank', rel: 'noopener noreferrer' }, toNodes(t.children, notes));
		return h(t.type === 'strong' ? 'strong' : 'em', null, toNodes(t.children, notes));
	});
}

/** Paragraph elements for a note: blank lines split paragraphs, single newlines become <br>. */
export function paragraphs(md, notes = null) {
	// Reference text lines ([^label]: ...) are shown as endnotes, not here.
	const body = String(md || '').replace(/\r\n?/g, '\n').split('\n').filter((l) => !DEF_RE.test(l.trim())).join('\n');
	return body.split(/\n\s*\n/).map((p) => p.replace(/^\n+|\s+$/g, '')).filter(Boolean)
		.map((p) => {
			const el = h('p');
			p.split('\n').forEach((line, i) => {
				if (i) el.append(h('br'));
				el.append(...inline(line, notes).map((n) => (n instanceof Node ? n : document.createTextNode(n))));
			});
			return el;
		});
}

function create(ctx, block0) {
	let block = block0;
	let editing = false;
	const view = h('div', { class: 'note-view', tabindex: '0', title: 'Click to edit', 'aria-label': 'Note', role: 'group', 'aria-roledescription': 'note, Enter to edit' });
	const empty = h('button', { type: 'button', class: 'note-empty' }, 'Write a note');
	const area = h('textarea', { class: 'note-area', 'aria-label': 'Note text', placeholder: 'Write a note', rows: 3, hidden: true, spellcheck: 'true' });
	const hint = h('div', { class: 'note-hint', hidden: true, 'aria-hidden': 'true' }, '**bold**  *italic*  [link](https://…)  reference[^name] with a line [^name]: its text  ^[inline note]');
	// Cite: search the AMYBO Zotero group (through the server, which holds the key) and insert a reference.
	const cite = h('button', { type: 'button', class: 'btn btn-sm note-cite', hidden: true, title: 'Insert a reference from the AMYBO Zotero library' }, 'Cite');
	cite.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the text box open
	cite.addEventListener('click', () => openCite());
	const el = h('div', { class: 'nb' }, view, empty, area, h('div', { class: 'note-tools' }, hint, cite));

	let notesSig = '';
	const notesNow = () => numberNotes(notesInOrder(ctx.report()));
	function paint() {
		clear(view);
		const notes = notesNow();
		notesSig = JSON.stringify(notes.list);
		const ps = paragraphs(block.md, notes);
		view.append(...ps);
		view.hidden = editing || !ps.length;
		empty.hidden = editing || ps.length > 0;
	}

	function grow() {
		area.style.height = 'auto';
		area.style.height = `${Math.max(area.scrollHeight + 2, 72)}px`;
	}

	function edit() {
		if (editing) return;
		editing = true;
		area.value = block.md;
		area.hidden = false;
		hint.hidden = false;
		cite.hidden = config.mode !== 'api';
		paint();
		grow();
		area.focus();
		area.setSelectionRange(area.value.length, area.value.length);
	}

	function done(keep) {
		if (!editing) return;
		editing = false;
		const v = area.value.replace(/\s+$/, '');
		area.hidden = true;
		hint.hidden = true;
		cite.hidden = true;
		const changed = keep && v !== block.md;
		paint();
		if (changed) ctx.patchBlock(block.id, { md: v });
		(view.hidden ? empty : view).focus({ preventScroll: true });
	}

	view.addEventListener('click', (e) => {
		if (e.target.closest('a')) return;
		if (getSelection && String(getSelection()).length) return;
		edit();
	});
	view.addEventListener('keydown', (e) => {
		if (e.target === view && (e.key === 'Enter' || e.key === ' ')) {
			e.preventDefault();
			edit();
		}
	});
	empty.addEventListener('click', edit);
	area.addEventListener('input', grow);
	let citing = false;
	area.addEventListener('blur', () => { if (!citing) done(true); });

	/** Insert [^key] at the caret and, unless already there, the line [^key]: text at the end. */
	function insertRef(item) {
		const label = `z${item.key}`;
		const v = area.value;
		const at = area.selectionStart ?? v.length;
		let next = `${v.slice(0, at)}[^${label}]${v.slice(area.selectionEnd ?? at)}`;
		if (!next.split('\n').some((l) => l.trim().startsWith(`[^${label}]:`))) next = `${next.replace(/\s+$/, '')}\n\n[^${label}]: ${item.text}${item.url ? ` ${item.url}` : ''}`;
		area.value = next;
		const caret = at + label.length + 3;
		area.focus();
		area.setSelectionRange(caret, caret);
		grow();
	}

	function openCite() {
		citing = true;
		const q = h('input', { type: 'search', class: 'inp', placeholder: 'Author, title or year', 'aria-label': 'Search the AMYBO Zotero library' });
		const out = h('ul', { class: 'cite-list', role: 'listbox', 'aria-label': 'Matches' });
		const msg = h('p', { class: 'ls-msg', 'aria-live': 'polite' });
		let timer = 0;
		let seq = 0;
		const search = async () => {
			const term = q.value.trim();
			clear(out);
			if (term.length < 2) { msg.textContent = 'Type at least two letters'; msg.className = 'ls-msg'; return; }
			const mine = ++seq;
			msg.textContent = 'Searching…';
			msg.className = 'ls-msg';
			try {
				const r = await fetch(`${config.apiBase}zotero?q=${encodeURIComponent(term)}`, { credentials: 'same-origin' });
				const j = await r.json().catch(() => ({}));
				if (mine !== seq) return;
				if (!r.ok) { msg.textContent = j.error || 'The library could not be searched.'; msg.className = 'ls-msg is-bad'; return; }
				msg.textContent = j.items.length ? '' : 'Nothing found';
				for (const it of j.items) {
					out.append(h('li', null, h('button', { type: 'button', class: 'cite-b', onclick: () => { closePopover(); citing = false; insertRef(it); } },
						h('b', null, it.short), h('span', null, it.text))));
				}
			} catch {
				if (mine === seq) { msg.textContent = 'The library could not be reached.'; msg.className = 'ls-msg is-bad'; }
			}
		};
		q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 300); });
		popover(cite, h('div', { class: 'cite-pop' }, h('b', null, 'Cite from AMYBO Zotero'), q, msg, out), {
			label: 'Cite', cls: 'pop-run', trap: true,
			onClose: () => { if (citing) { citing = false; area.focus(); } },
		});
		q.focus();
	}
	area.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			done(false);
		} else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			done(true);
		}
	});

	paint();
	return {
		el,
		update(b) {
			const md = block.md;
			block = b;
			if (!editing && (md !== b.md || JSON.stringify(notesNow().list) !== notesSig)) paint();
		},
		destroy() {},
		menuItems() {
			return [{ label: 'Edit note', icon: 'note', onSelect: () => setTimeout(edit, 0) }];
		},
		focus() {
			edit();
		},
	};
}
