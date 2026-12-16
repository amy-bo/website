// Links block: a list of hyperlinks (text and address), each opening in a new tab. Add, edit and remove in place.
// Text sections take inline links too: [text](https://…) in a Text section.

import { registerBlock } from './index.js';
import { h, clear, icon, iconButton } from '../widgets.js';

registerBlock('links', { label: 'Links', icon: 'link', create });

/** An address the report keeps: http(s), or a path on this site; '' otherwise (report.js checks again). */
function cleanUrl(v) {
	const t = String(v || '').trim();
	if (!t) return '';
	if (/^\/(?!\/)\S*$/.test(t)) return t;
	const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`;
	try {
		const u = new URL(withScheme);
		return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
	} catch {
		return '';
	}
}

function create(ctx, block0) {
	let block = block0;
	const head = ctx.ui.header(block, { title: block.title, placeholder: 'Links', controls: [] });
	const list = h('ul', { class: 'links-list' });
	const text = h('input', { type: 'text', class: 'inp', placeholder: 'Text (optional)', maxlength: 120, 'aria-label': 'Link text' });
	const url = h('input', { type: 'url', class: 'inp', placeholder: 'https://…', 'aria-label': 'Link address' });
	const add = h('button', { type: 'submit', class: 'btn btn-sm', title: 'Add this link' }, icon('plus', 16), h('span', null, 'Add link'));
	const msg = h('p', { class: 'ls-msg', 'aria-live': 'polite' });
	const form = h('form', { class: 'links-add', novalidate: true }, text, url, add);
	const el = h('div', { class: 'links' }, head, list, form, msg);

	form.addEventListener('submit', (e) => {
		e.preventDefault();
		const u = cleanUrl(url.value);
		if (!u) {
			msg.textContent = 'Enter a web address (https://…) or a page on this site (/…)';
			msg.className = 'ls-msg is-bad';
			url.focus();
			return;
		}
		msg.textContent = '';
		ctx.patchBlock(block.id, { items: [...block.items, { text: text.value.trim(), url: u }] });
		text.value = '';
		url.value = '';
		text.focus();
	});

	function paint() {
		head.setTitle(block.title, 'Links');
		clear(list);
		block.items.forEach((it, i) => {
			const a = h('a', { href: it.url, target: '_blank', rel: 'noopener noreferrer', title: `${it.url} (opens in a new tab)` }, it.text || it.url);
			const del = iconButton('trash', `Remove “${it.text || it.url}”`, () => ctx.patchBlock(block.id, { items: block.items.filter((_, k) => k !== i) }), { cls: 'ib-sm' });
			list.append(h('li', null, icon('link', 16), a, del));
		});
		list.hidden = !block.items.length;
	}
	paint();
	return {
		el,
		update(b) {
			block = b;
			paint();
		},
		destroy() {},
	};
}
