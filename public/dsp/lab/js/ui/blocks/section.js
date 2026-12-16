// Section block: a titled container that holds other sections of any type, sections included, so sections nest to any
// depth. Children are the blocks whose `parent` is this section's id (report.js); the app renders them into `body`.
// Start state: expanded (the default), collapsed, or fixed (always open, no twisty). Opening and closing on the page is a
// view choice: it is not saved and not an undo step.

import { registerBlock } from './index.js';
import { h, icon, menu } from '../widgets.js';

const STARTS = [
	{ value: 'expanded', label: 'Starts expanded' },
	{ value: 'collapsed', label: 'Starts collapsed' },
	{ value: 'fixed', label: 'Always open (no twisty)' },
];

registerBlock('section', { label: 'Section', icon: 'section', create });

function create(ctx, block0) {
	let block = block0;
	let open = block.start !== 'collapsed';
	const twisty = h('button', { type: 'button', class: 'ib ib-sm sec-twisty', 'aria-expanded': String(open) }, icon('chevron', 16));
	const head = ctx.ui.header(block, { title: block.title, placeholder: 'Section', controls: [] });
	head.classList.add('sec-head');
	head.prepend(twisty);
	const body = h('div', { class: 'sec-body', role: 'group' });
	const el = h('div', { class: 'sec' }, head, body);

	function paint() {
		const fixed = block.start === 'fixed';
		if (fixed) open = true;
		twisty.hidden = fixed;
		twisty.setAttribute('aria-expanded', String(open));
		const name = block.title || 'Section';
		twisty.title = open ? `Collapse “${name}”` : `Expand “${name}”`;
		twisty.setAttribute('aria-label', twisty.title);
		el.classList.toggle('is-closed', !open);
		body.hidden = !open;
		head.setTitle(block.title, 'Section');
	}
	twisty.addEventListener('click', () => {
		open = !open;
		paint();
	});
	paint();

	return {
		el,
		body,
		update(b) {
			const startChanged = b.start !== block.start;
			block = b;
			if (startChanged) open = b.start !== 'collapsed';
			paint();
		},
		destroy() {},
		menuItems() {
			return [{
				label: 'Start state', icon: 'section', onSelect: () => {
					const anchor = el.closest('.block') ? el.closest('.block').querySelector('.block-more') : twisty;
					menu(anchor, STARTS.map((s) => ({ label: s.label, radio: true, checked: block.start === s.value, onSelect: () => ctx.patchBlock(block.id, { start: s.value }) })), { label: 'Start state' });
				},
			}];
		},
	};
}
