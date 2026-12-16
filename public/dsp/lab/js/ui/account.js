// Account corner of the top bar: "Log in" when nobody is signed in (a dialog with Log in and Sign up), else the
// person's initial, whose menu says who they are and logs them out. One address for everyone: the report page itself.
//
// The server's /dsp/login?as=<email>&to=<path> signs in and comes back to the page (src/dsp/server.ts): on the local
// and tunnel server it sets the stand-in sign-in; on amybo.org it hands over to Cloudflare Access's email code.
// /dsp/login?as=none&to=<path> logs out.

import { h, clear, icon, dialog, menu } from './widgets.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The address that signs in as `email` (or out, with 'none') and comes back here. */
export function loginUrl(email, { signup = false } = {}) {
	const to = location.pathname + location.search;
	const p = new URLSearchParams({ as: email, to });
	if (signup) p.set('signup', '1');
	return `/dsp/login?${p.toString()}`;
}

/** Fill `host` for `me` ({ id, name } or null); `guest` = signed in only as the stand-in visitor with no name. */
export function renderAccount(host, me, { mode = 'api' } = {}) {
	clear(host);
	if (mode !== 'api') return;
	if (!me || me.guest) {
		const b = h('button', { type: 'button', class: 'btn btn-quiet login-b', title: 'Log in, or sign up', onclick: () => openLogin() }, 'Log in');
		host.append(b);
		return;
	}
	const who = me.name || 'You';
	const b = h('button', { type: 'button', class: 'ib avatar', title: `Signed in as ${who}`, 'aria-label': `Signed in as ${who}`, 'aria-haspopup': 'menu' },
		h('span', { class: 'avatar-i', 'aria-hidden': 'true' }, who.slice(0, 1).toUpperCase()));
	b.addEventListener('click', () => menu(b, [
		{ label: `Signed in as ${who}`, disabled: true },
		'sep',
		{ label: 'Log out', icon: 'close', onSelect: () => { location.href = loginUrl('none'); } },
	], { label: 'Account' }));
	host.append(b);
}

/** The Log in dialog, with a Sign up tab for people without a login. */
export function openLogin({ start = 'login', dismissable = true, reason = '' } = {}) {
	let tab = start;
	const body = h('div', { class: 'login' });
	const dlg = dialog('Log in to AMYBO DSP', body, { cls: 'ls-dlg login-dlg' });
	if (!dismissable) dlg.el && dlg.el.classList.add('is-required');
	const paint = () => {
		clear(body);
		const tabs = h('div', { class: 'seg login-tabs', role: 'tablist' },
			h('button', { type: 'button', class: 'seg-b', role: 'tab', 'aria-selected': String(tab === 'login'), 'aria-checked': String(tab === 'login'), onclick: () => { tab = 'login'; paint(); } }, 'Log in'),
			h('button', { type: 'button', class: 'seg-b', role: 'tab', 'aria-selected': String(tab === 'signup'), 'aria-checked': String(tab === 'signup'), onclick: () => { tab = 'signup'; paint(); } }, 'Sign up'));
		const email = h('input', { type: 'email', class: 'inp', id: 'lg-email', autocomplete: 'email', required: true, spellcheck: 'false', placeholder: 'you@example.org' });
		const msg = h('p', { class: 'ls-msg', 'aria-live': 'polite' });
		const go = h('button', { type: 'submit', class: 'btn btn-primary' }, tab === 'login' ? 'Log in' : 'Sign up');
		const form = h('form', { class: 'ls-form', novalidate: true },
			reason ? h('p', { class: 'login-lead' }, `${reason}. Looking needs no account.`) : null,
			tab === 'signup' ? h('p', { class: 'login-lead' }, 'New to AMYBO DSP? Enter your email. You choose the name others see next.') : null,
			h('label', { class: 'field', for: 'lg-email' }, 'Email'), email, msg,
			h('div', { class: 'ls-actions' }, go));
		form.addEventListener('submit', (e) => {
			e.preventDefault();
			const v = email.value.trim();
			if (!EMAIL.test(v)) {
				msg.textContent = 'Enter an email address';
				msg.className = 'ls-msg is-bad';
				email.setAttribute('aria-invalid', 'true');
				email.focus();
				return;
			}
			go.disabled = true;
			location.href = loginUrl(v.toLowerCase(), { signup: tab === 'signup' });
		});
		body.append(tabs, form);
		requestAnimationFrame(() => email.focus());
	};
	paint();
	return dlg;
}

export { icon };
