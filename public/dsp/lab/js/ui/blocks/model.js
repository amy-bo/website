// 3D model block: a model page (the write-ups' three.js pages, /api/dsp/media/<name>.html, or any https page) shown in a
// sandboxed frame. The server serves model pages with their own sandbox CSP; the frame adds one more.

import { registerBlock } from './index.js';
import { h, icon } from '../widgets.js';

registerBlock('model', { label: '3D model', icon: 'cube', create });

function cleanUrl(v) {
	const t = String(v || '').trim();
	if (/^\/(?!\/)\S*$/.test(t)) return t;
	try {
		const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`);
		return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
	} catch {
		return '';
	}
}

function create(ctx, block0) {
	let block = block0;
	const head = ctx.ui.header(block, { title: block.title, placeholder: '3D model', controls: [] });
	const frameHost = h('div', { class: 'model-frame' });
	const url = h('input', { type: 'url', class: 'inp', placeholder: 'Address of a 3D model page', 'aria-label': '3D model page address' });
	const set = h('button', { type: 'submit', class: 'btn btn-sm' }, icon('cube', 16), h('span', null, 'Show model'));
	const msg = h('p', { class: 'ls-msg', 'aria-live': 'polite' });
	const form = h('form', { class: 'links-add', novalidate: true }, url, set);
	const el = h('div', { class: 'model' }, head, frameHost, form, msg);
	form.addEventListener('submit', (e) => {
		e.preventDefault();
		const u = cleanUrl(url.value);
		if (!u) {
			msg.textContent = 'Enter the address of a model page';
			msg.className = 'ls-msg is-bad';
			return;
		}
		msg.textContent = '';
		ctx.patchBlock(block.id, { src: u });
	});
	let shown = null;
	function paint() {
		head.setTitle(block.title, '3D model');
		if (block.src !== shown) {
			shown = block.src;
			frameHost.textContent = '';
			if (block.src) {
				frameHost.append(h('iframe', { src: block.src, title: block.title || '3D model', sandbox: 'allow-scripts allow-popups', loading: 'lazy', referrerpolicy: 'no-referrer' }));
			}
		}
		frameHost.hidden = !block.src;
		url.value = block.src || '';
		set.lastChild.textContent = block.src ? 'Change model' : 'Show model';
	}
	paint();
	return { el, update(b) { block = b; paint(); }, destroy() {} };
}
