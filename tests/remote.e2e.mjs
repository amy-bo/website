#!/usr/bin/env node
/**
 * Browser test of amybo.org/remote against `wrangler pages dev ./dist` with a local D1 database and a stand-in for
 * Cloudflare's API (so nothing touches the live Access policy). Chromium and WebKit, both at iPhone size.
 *
 *   npm run build:test && node tests/remote.e2e.mjs
 *
 * Environment: PLAYWRIGHT_CORE (path to a playwright-core install, if it is not in node_modules), REMOTE_E2E_PORT (9431;
 * the stand-in API listens on the next port), REMOTE_E2E_SHOTS (a folder for screenshots).
 * The bioreactor's own address is never opened: the browser's requests to it are answered by a stub page.
 */
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pw = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const PORT = Number(process.env.REMOTE_E2E_PORT || 9431);
const API_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.REMOTE_E2E_SHOTS || '';
const PERSIST = '.wrangler/remote-e2e-state';
const DB = 'amybo-rsvp-eu';
const ACCOUNT = 'a'.repeat(32);
const APP = '11111111-2222-3333-4444-555555555555';
const CF_TOKEN = 'fake-cloudflare-token';
const PI_TOKEN = randomBytes(24).toString('hex');
const REACTOR = 'https://remote.amybo.org/';

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : `\n    ${detail}`}`); if (!ok) failed++; };

// ---- a stand-in for Cloudflare's API: one Access application with one reusable policy ----
const cf = { calls: [], puts: [], badAuth: 0, policy: { id: 'pol-1', name: 'AMYBO remote', decision: 'allow', reusable: true, app_count: 1, include: [{ email: { email: 'hello@amybo.org' } }], exclude: [], require: [], session_duration: '24h' } };
const api = createServer((req, res) => {
	let body = '';
	req.on('data', (c) => (body += c));
	req.on('end', () => {
		const path = req.url.replace(`/client/v4/accounts/${ACCOUNT}`, '').split('?')[0];
		cf.calls.push(`${req.method} ${path}`);
		if (req.headers.authorization !== `Bearer ${CF_TOKEN}`) cf.badAuth++;
		const send = (result, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: status === 200, result, errors: [] })); };
		if (req.method === 'GET' && path === `/access/apps/${APP}`) return send({ id: APP, aud: 'pi-aud', domain: 'remote.amybo.org', self_hosted_domains: ['remote.amybo.org'], policies: [{ id: 'pol-1', name: cf.policy.name, decision: 'allow', reusable: true }] });
		if (req.method === 'GET' && path === '/access/policies/pol-1') return send(cf.policy);
		if (req.method === 'PUT' && path === '/access/policies/pol-1') { const b = JSON.parse(body); cf.puts.push(b); cf.policy = { ...cf.policy, ...b }; return send(cf.policy); }
		if (req.method === 'POST' && path === '/access/organizations/revoke_user') return send(true);
		if (req.method === 'GET' && path === '/access/users') return send([]);
		if (req.method === 'GET' && path === '/access/logs/access_requests') return send([]);
		return send(null, 404);
	});
});
const policyEmails = () => cf.policy.include.filter((r) => r.email).map((r) => r.email.email).sort();

// ---- .dev.vars, the database, the server ----
const devVarsBackup = existsSync('.dev.vars') ? readFileSync('.dev.vars', 'utf8') : null;
writeFileSync('.dev.vars', [
	'DEV_MODE=true', `SITE_URL=${BASE}`, `TOKEN_SECRET=${randomBytes(32).toString('hex')}`, 'TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA',
	'ADMIN_EMAILS=hello@amybo.org', 'NOTIFY_EMAIL=hello@amybo.org', 'REGISTER_MIN_MS=0', `CF_ACCESS_API_TOKEN=${CF_TOKEN}`, `CF_ACCOUNT_ID=${ACCOUNT}`,
	`CF_API_BASE=http://127.0.0.1:${API_PORT}/client/v4`, `REMOTE_AUDIT_TOKEN_SHA256=${createHash('sha256').update(PI_TOKEN).digest('hex')}`, '',
].join('\n'));
const restore = () => { if (devVarsBackup !== null) writeFileSync('.dev.vars', devVarsBackup); else rmSync('.dev.vars', { force: true }); };
const wr = (args) => execFileSync('npx', ['wrangler', ...args], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CI: '1' } });
const sql = (command) => wr(['d1', 'execute', DB, '--local', '--persist-to', PERSIST, '--command', command]);

let server;
let browsers = [];
async function stop() {
	for (const b of browsers) await b.close().catch(() => {});
	if (server) server.kill('SIGTERM');
	api.close();
	restore();
}

const admin = async (body) => {
	const r = await fetch(`${BASE}/api/admin/remote`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) });
	const j = await r.json();
	if (!j.ok) throw new Error(`admin ${body.action}: ${j.error}`);
	return j;
};

async function run() {
	rmSync(PERSIST, { recursive: true, force: true });
	if (SHOTS) mkdirSync(SHOTS, { recursive: true });
	await new Promise((r) => api.listen(API_PORT, '127.0.0.1', r));
	wr(['d1', 'migrations', 'apply', DB, '--local', '--persist-to', PERSIST]);
	let log = '';
	server = spawn('npx', ['wrangler', 'pages', 'dev', './dist', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', PERSIST], { env: { ...process.env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
	server.stdout.on('data', (d) => (log += d));
	server.stderr.on('data', (d) => (log += d));
	for (let i = 0; ; i++) {
		if (await fetch(`${BASE}/api/remote/experiments`).then((r) => r.ok, () => false)) break;
		if (i > 120) throw new Error(`wrangler pages dev did not start:\n${log.slice(-3000)}`);
		await new Promise((r) => setTimeout(r, 500));
	}

	// The organiser opens the experiment and makes a class code.
	const ends = new Date(Date.now() + 15 * 864e5).toISOString().slice(0, 10);
	await admin({ action: 'experiment.save', id: 1, name: 'AEP remote users', hostname: 'remote.amybo.org', status: 'open', ends_on: ends, access_app_id: APP, offered: true });
	const { code, expires_on } = await admin({ action: 'code.create', id: 1 });
	check('admin: a class code of 8 characters, expiring on the last day of the course', /^[A-Z0-9]{8}$/.test(code) && expires_on === ends, `${code} ${expires_on}`);

	const targets = [
		['chromium', pw.chromium, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }],
		['webkit', pw.webkit, { ...pw.devices['iPhone 13'] }],
	];
	for (const [name, type, device] of targets) {
		const browser = await type.launch();
		browsers.push(browser);
		const shot = async (page, file) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${file}.png`, fullPage: true }); };
		const fresh = async () => {
			const ctx = await browser.newContext(device);
			// The bioreactor's own address is never opened: a stub stands in for Cloudflare's sign-in page.
			await ctx.route('https://remote.amybo.org/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>stub</title><h1>Bioreactor sign-in (stub)</h1>' }));
			// The wait for Cloudflare to apply a new sign-in list (20 s on the site) is shortened here.
			await ctx.addInitScript(() => { window.AMYBO_REMOTE_WAIT_MS = 2500; });
			const page = await ctx.newPage();
			return { ctx, page };
		};
		// The cookie's path is /remote, so it is asked for by that address.
		const cookie = async (ctx) => (await ctx.cookies(`${BASE}/remote/`)).find((c) => c.name === 'amybo_remote');
		const fill = async (page, email, publicName, { consent = true, remember = false, supervisor = true } = {}) => {
			await page.fill('#remote-email', email);
			await page.fill('#remote-name', publicName);
			if (consent) await page.check('#remote-consent');
			if (supervisor) await page.check('#remote-supervisor');
			if (remember) await page.check('#remote-remember');
			await page.waitForFunction(() => !!document.querySelector('[name="cf-turnstile-response"]')?.value, null, { timeout: 30000 });
		};
		const submit = (page) => page.click('#remote-form button[type=submit]');
		// Where the server sends this browser (with its cookies) for a path. Asked without following the redirect:
		// Playwright does not hand redirected requests to the stub, and the real address must not be opened.
		const sentTo = async (ctx, path) => { const r = await ctx.request.get(`${BASE}${path}`, { maxRedirects: 0 }); return r.status() === 302 ? r.headers().location : `${r.status()}`; };
		const tag = name === 'chromium' ? 'c' : 'w';

		// 1. The class link, with cookie consent: straight to the bioreactor's sign-in.
		{
			const { ctx, page } = await fresh();
			await page.goto(`${BASE}/remote?${code}`);
			check(`${name}: the class link fills in the code`, (await page.inputValue('#remote-code')) === code);
			const words = (await page.innerText('#remote-notice')).trim().split(/\s+/).length + (await page.innerText('label.choice >> nth=0')).trim().split(/\s+/).length + (await page.innerText('label.choice >> nth=1')).trim().split(/\s+/).length;
			check(`${name}: the notice and the two consent lines are under 80 words (${words})`, words < 80);
			check(`${name}: the supervisor box is unticked to start with, and names nobody`, !(await page.isChecked('#remote-supervisor')) && (await page.innerText('label.choice >> nth=1')).trim() === 'Share my email and my sign-in and time record with my course supervisor.');
			// The course's rule for this code: the supervisor box is needed.
			await fill(page, `${tag}1@example.org`, `${name} One`, { supervisor: false });
			await submit(page);
			await page.waitForSelector('#remote-result.error');
			check(`${name}: without the supervisor box (required for this code) → told so, not signed up`, /second box ticked/.test(await page.innerText('#remote-result')) && !policyEmails().includes(`${tag}1@example.org`));
			await shot(page, '0-supervisor-needed');
			check(`${name}: the notice says how long records are kept, and who sees what`, /kept until the experiment ends, then deleted within 30 days/.test(await page.innerText('#remote-notice')) && /Only the organiser/.test(await page.innerText('#remote-notice')));
			check(`${name}: the page does not scroll sideways`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
			await fill(page, `${tag}1@example.org`, `${name} One`, { remember: true });
			await shot(page, '1-code-link-filled');
			await submit(page);
			await page.waitForSelector('#remote-wait', { state: 'visible' });
			check(`${name}: after signing up, "Getting your access ready…" holds them here first`, /Getting your access ready/.test(await page.innerText('#remote-wait')) && page.url().startsWith(BASE) && (await page.isHidden('#remote-form')));
			await shot(page, '1b-getting-access-ready');
			await page.waitForURL(REACTOR, { timeout: 15000 });
			check(`${name}: code link with cookie consent → the bioreactor's sign-in`, page.url() === REACTOR);
			const c = await cookie(ctx);
			check(`${name}: one first-party cookie, holding only the experiment's number`, c?.value === '1' && c.path === '/remote' && c.sameSite === 'Lax' && (await ctx.cookies(`${BASE}/remote/`)).filter((x) => !x.name.startsWith('cf')).length === 1, JSON.stringify(await ctx.cookies()));
			check(`${name}: on the Access policy at once`, policyEmails().includes(`${tag}1@example.org`), policyEmails().join());

			// 3. A returning visit with the cookie: straight in, by the short address or the class link.
			check(`${name}: returning with the cookie → straight to the bioreactor`, (await sentTo(ctx, '/remote/')) === REACTOR && (await sentTo(ctx, '/remote')) === REACTOR);
			check(`${name}: returning by the class link with the cookie → straight to the bioreactor`, (await sentTo(ctx, `/remote?${code}`)) === REACTOR);
			await page.goto(`${BASE}/remote/?form`);
			check(`${name}: /remote/?form shows the page, and says the browser is remembered`, await page.isVisible('#remote-remembered'));
			await shot(page, '3-remembered');
			await page.click('#remote-forget');
			await page.waitForSelector('#remote-remembered', { state: 'hidden' });
			check(`${name}: Forget this browser removes the cookie`, !(await cookie(ctx)));
			await page.goto(`${BASE}/remote/`);
			check(`${name}: and then /remote shows the page again`, page.url().startsWith(BASE));
			await ctx.close();
		}

		// 0. The spam check blocked in the browser (a content blocker, a strict network): the class link still signs up;
		//    without a code the page says why, keeps what was typed, and offers to try again.
		{
			const { ctx, page } = await fresh();
			await ctx.route('https://challenges.cloudflare.com/**', (route) => route.abort());
			await page.goto(`${BASE}/remote?${code}`);
			await page.fill('#remote-email', `${tag}9@example.org`);
			await page.fill('#remote-name', `${name} Blocked`);
			await page.check('#remote-consent');
			await page.check('#remote-supervisor');
			check(`${name}: spam check blocked: no widget, no token`, (await page.locator('[name="cf-turnstile-response"]').count()) === 0);
			await submit(page);
			await page.waitForSelector('#remote-login', { state: 'visible' });
			check(`${name}: spam check blocked + class code → signed up all the same`, (await page.innerText('#remote-login-title')) === 'You are signed up' && policyEmails().includes(`${tag}9@example.org`));
			await page.goto(`${BASE}/remote/`);
			await page.fill('#remote-email', `${tag}8@example.org`);
			await page.fill('#remote-name', `${name} NoCode`);
			await page.check('#remote-consent');
			await submit(page);
			await page.waitForSelector('#remote-result.error');
			check(`${name}: spam check blocked, no code → told why, with a retry, and what was typed is kept`, /spam check could not load/.test(await page.innerText('#remote-result')) && (await page.isVisible('#remote-spam-again')) && (await page.inputValue('#remote-email')) === `${tag}8@example.org` && (await page.inputValue('#remote-name')) === `${name} NoCode`);
			await shot(page, '9-spam-check-blocked');
			await page.click('#remote-spam-again');
			check(`${name}: the retry keeps the form as it was`, (await page.inputValue('#remote-email')) === `${tag}8@example.org` && page.url() === `${BASE}/remote/`);
			await ctx.close();
		}

		// 2. The class link without cookie consent: the sign-in step, no cookie.
		{
			const { ctx, page } = await fresh();
			await page.goto(`${BASE}/remote?${code}`);
			await fill(page, `${tag}2@example.org`, `${name} Two`);
			await submit(page);
			await page.waitForSelector('#remote-login', { state: 'visible' });
			check(`${name}: code link without consent → "You are signed up" and the sign-in button`, (await page.innerText('#remote-login-title')) === 'You are signed up' && (await page.getAttribute('#remote-open', 'href')) === REACTOR);
			check(`${name}: … with [Consent to cookies to bypass future logins]`, await page.isVisible('#remote-consent-cookie'));
			check(`${name}: … after the wait, which is over`, await page.isHidden('#remote-wait'));
			check(`${name}: … and "No code within a minute? Press Send login code again."`, (await page.innerText('#remote-resend')).trim() === 'No code within a minute? Press Send login code again.');
			check(`${name}: … and no cookie of ours`, !(await cookie(ctx)));
			await shot(page, '2-signed-up-no-cookie');
			await Promise.all([page.waitForURL(REACTOR), page.click('#remote-open')]);
			check(`${name}: the sign-in button opens the bioreactor's sign-in`, page.url() === REACTOR);
			await ctx.close();
		}

		// 4. A returning visit without the cookie: the button, the sign-in step, and consent there.
		{
			const { ctx, page } = await fresh();
			await page.goto(`${BASE}/remote/`);
			check(`${name}: returning without the cookie → the page, with [I signed up without cookie consent]`, page.url().startsWith(BASE) && (await page.isVisible('#remote-returning')));
			await shot(page, '4-returning-no-cookie');
			await page.click('#remote-returning');
			await page.waitForSelector('#remote-login', { state: 'visible' });
			check(`${name}: the button shows the short sign-in step`, (await page.isVisible('#remote-open')) && !(await page.isVisible('#remote-form')));
			await shot(page, '4-sign-in-step');
			await Promise.all([page.waitForURL(REACTOR), page.click('#remote-consent-cookie')]);
			check(`${name}: consenting there sets the cookie and goes on to the bioreactor`, (await cookie(ctx))?.value === '1');
			check(`${name}: … and later visits go straight in`, (await sentTo(ctx, '/remote/')) === REACTOR);
			await ctx.close();
		}

		// 5. A wrong code, and an expired one.
		{
			const { ctx, page } = await fresh();
			await page.goto(`${BASE}/remote?WRONG${tag.toUpperCase()}99`);
			await fill(page, `${tag}5@example.org`, `${name} Five`, { remember: true });
			await submit(page);
			await page.waitForSelector('#remote-result.error');
			check(`${name}: a wrong code is refused, in words`, /not valid, or has expired/.test(await page.innerText('#remote-result')) && page.url().startsWith(BASE) && !(await cookie(ctx)));
			await shot(page, '5-wrong-code');
			sql(`UPDATE remote_class_codes SET expires_on = '2020-01-01' WHERE code = '${code}'`);
			await page.fill('#remote-code', code);
			await page.waitForFunction(() => !!document.querySelector('[name="cf-turnstile-response"]')?.value, null, { timeout: 30000 });
			await submit(page);
			await page.waitForFunction(() => document.querySelector('#remote-form button[type=submit]')?.disabled === false);
			check(`${name}: an expired code is refused`, /not valid, or has expired/.test(await page.innerText('#remote-result')));
			sql(`UPDATE remote_class_codes SET expires_on = '${ends}' WHERE code = '${code}'`);

			// 6. A public name someone else has.
			await page.fill('#remote-name', `${name.toUpperCase()}  one`);
			await page.waitForFunction(() => !!document.querySelector('[name="cf-turnstile-response"]')?.value, null, { timeout: 30000 });
			await submit(page);
			await page.waitForFunction(() => /already taken/.test(document.querySelector('#remote-result')?.textContent ?? ''));
			check(`${name}: a duplicate public name is refused, and the field is marked`, (await page.getAttribute('#remote-name', 'aria-invalid')) === 'true');
			await shot(page, '6-duplicate-name');
			check(`${name}: nobody was signed up by the refused attempts`, !policyEmails().includes(`${tag}5@example.org`));

			// Without a code: an application for approval by hand.
			await page.fill('#remote-code', '');
			await page.fill('#remote-name', `${name} Five`);
			await page.waitForFunction(() => !!document.querySelector('[name="cf-turnstile-response"]')?.value, null, { timeout: 30000 });
			await submit(page);
			await page.waitForFunction(() => /check your email/.test(document.querySelector('#remote-result')?.textContent ?? ''));
			check(`${name}: without a code → "check your email", and not on the policy`, !policyEmails().includes(`${tag}5@example.org`));
			await shot(page, '7-no-code-applied');
			await ctx.close();
		}
	}

	// The organiser's page: the code, its link and QR, who signed up, and the sync line.
	{
		const browser = browsers[0];
		for (const [label, opts] of [['desktop', { viewport: { width: 1280, height: 900 } }], ['phone', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true }]]) {
			const ctx = await browser.newContext(opts);
			const page = await ctx.newPage();
			await page.goto(`${BASE}/admin/remote/`);
			const html = await page.content();
			check(`admin (${label}): the code, its link, a QR code, and the people who signed up with it`, html.includes(code) && (await page.inputValue('input.link')) === `${BASE}/remote/?${code}` && (await page.locator('.qr svg').count()) === 1 && /chromium One/.test(html) && /c1@example\.org/.test(html));
			check(`admin (${label}): the sync line`, /Access policy in sync/.test(await page.innerText('#sync')));
			if (SHOTS) await page.screenshot({ path: `${SHOTS}/admin-${label}.png`, fullPage: true });
			if (SHOTS && label === 'desktop') await page.locator('.qr').screenshot({ path: `${SHOTS}/admin-qr.png`, scale: 'css' });
			if (label === 'desktop') {
				// One-click remove.
				page.on('dialog', (d) => d.accept());
				await page.locator('tr', { hasText: 'w2@example.org' }).locator('button[data-act="application.reject"]').first().click();
				await page.waitForFunction(() => /Saved/.test(document.getElementById('msg')?.textContent ?? ''));
				check('admin: Remove takes the person off the Access policy', !policyEmails().includes('w2@example.org') && policyEmails().includes('c2@example.org'), policyEmails().join());
				await page.goto(`${BASE}/admin/remote/activity/`);
				check('admin: the activity page shows public names with emails', /<b>chromium One<\/b>/.test(await page.content()));
				await page.screenshot({ path: SHOTS ? `${SHOTS}/admin-activity.png` : undefined, fullPage: true });
			}
			await ctx.close();
		}
	}

	// Time spent: the Pi's minutes, the organiser's table, and the two CSVs.
	{
		const sha = (e) => createHash('sha256').update(e).digest('hex');
		const start = Date.now() - 3 * 3600e3;
		const mins = (email, from, n, changes = 0) => Array.from({ length: n }, (_, i) => ({ user: sha(email), at: new Date(start + (from + i) * 60000).toISOString(), changes: i === 0 ? changes : 0 }));
		const sent = await fetch(`${BASE}/api/remote/presence`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${PI_TOKEN}` }, body: JSON.stringify({ hostname: 'remote.amybo.org', beats: [...mins('c1@example.org', 0, 25, 3), ...mins('c1@example.org', 60, 50), ...mins('c2@example.org', 5, 8, 1), ...mins('w1@example.org', 0, 2)] }) });
		check('time spent: the Pi sends minutes by hashed address', sent.status === 200 && (await sent.json()).stored === 85);
		check('time spent: refused without the Pi token', (await fetch(`${BASE}/api/remote/presence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status === 401);
		// Make the code's supervisor box optional, and sign one person up without it.
		await admin({ action: 'code.supervisor', code, required: false });
		const j = await (await fetch(`${BASE}/api/remote/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'private@example.org', public_name: 'Keeps Private', code, consent: true, supervisor: false, 'cf-turnstile-response': 'x' }) })).json();
		check('supervisor box optional (the organiser\'s switch): sign-up works without it', j.ok === true && j.joined === true, JSON.stringify(j));
		await fetch(`${BASE}/api/remote/presence`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${PI_TOKEN}` }, body: JSON.stringify({ hostname: 'remote.amybo.org', beats: mins('private@example.org', 0, 4) }) });
		const ctx = await browsers[0].newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
		const page = await ctx.newPage();
		await page.goto(`${BASE}/admin/remote/activity/`);
		const text = await page.innerText('body');
		check('time spent (admin): per public name with email, total and sessions', /Time spent/.test(text) && /chromium One\s+c1@example\.org\s+1 h 15 min\s+2 session\(s\)/.test(text) && /25 min · 3 change\(s\)/.test(text) && /Keeps Private\s+private@example\.org\s+4 min/.test(text), text.slice(text.indexOf('Time spent'), text.indexOf('Time spent') + 600));
		if (SHOTS) await page.screenshot({ path: `${SHOTS}/admin-activity-time.png`, fullPage: true });
		const grab = async (kind) => { const [d] = await Promise.all([page.waitForEvent('download'), page.click(`a[href^="?csv=${kind}"]`)]); return { name: d.suggestedFilename(), text: readFileSync(await d.path(), 'utf8') }; };
		const all = await grab('time');
		check('time spent: the CSV download has everyone, sessions and totals', /^remote-time-remote\.amybo\.org-.*\.csv$/.test(all.name) && all.text.startsWith('public_name,email,record,start_utc,end_utc,minutes,changes,ip,country,shares_with_supervisor') && /chromium One,c1@example\.org,total,,,75,3,,,yes/.test(all.text) && /Keeps Private,private@example\.org,total,,,4,0,,,no/.test(all.text), all.text.slice(0, 400));
		const sup = await grab('supervisor');
		check('export for the supervisor: only the people who agreed, without IP addresses', /^remote-for-supervisor-/.test(sup.name) && /chromium One,c1@example\.org,total,,,75,3,20\d\d-/.test(sup.text) && !/private@example\.org|hello@amybo\.org|,ip,/.test(sup.text), sup.text.slice(0, 400));
		if (SHOTS) { writeFileSync(`${SHOTS}/time.csv`, all.text); writeFileSync(`${SHOTS}/for-supervisor.csv`, sup.text); }
		await ctx.close();
	}

	// What the Pi is given: names by hashed address, with its own token only.
	{
		const sha = (e) => createHash('sha256').update(e).digest('hex');
		const r = await fetch(`${BASE}/api/remote/names?hostname=remote.amybo.org`, { headers: { authorization: `Bearer ${PI_TOKEN}` } });
		const j = await r.json();
		check('names for the Pi: by SHA-256 of the email, no address in the answer', r.status === 200 && j.names[sha('c1@example.org')] === 'chromium One' && j.names[sha('hello@amybo.org')] === 'AMYBO admin' && !JSON.stringify(j).includes('@') && j.ends_on === ends && j.keep_days === 30, JSON.stringify(j).slice(0, 300));
		check('names for the Pi: refused without its token', (await fetch(`${BASE}/api/remote/names?hostname=remote.amybo.org`)).status === 401);
	}

	// The calls to Cloudflare.
	const last = cf.puts.at(-1);
	check('Cloudflare API: every call carried the bearer token; only the app, the policy and sign-outs were touched', cf.badAuth === 0 && cf.calls.every((c) => /^(GET \/access\/apps\/[0-9a-f-]+|GET \/access\/policies\/pol-1|PUT \/access\/policies\/pol-1|POST \/access\/organizations\/revoke_user|GET \/access\/users|GET \/access\/logs\/access_requests)$/.test(c)), [...new Set(cf.calls)].join(', '));
	check('Cloudflare API: the policy is sent back whole, with only its email rules replaced', !!last && last.name === 'AMYBO remote' && last.decision === 'allow' && last.session_duration === '24h' && last.id === undefined && last.include.every((r) => Object.keys(r).join() === 'email'), JSON.stringify(last).slice(0, 300));

	// 7. The rate limit, last: 100 wrong codes from one address (MAX_BAD_CODES_PER_IP), then even the right code is refused there.
	{
		const body = (c, i) => JSON.stringify({ email: `x${i}@example.org`, public_name: `Guess ${i}`, code: c, consent: true, 'cf-turnstile-response': 'x' });
		const statuses = [];
		for (let i = 0; i < 102; i++) statuses.push((await fetch(`${BASE}/api/remote/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(`GUESS${String(i).padStart(3, '0')}`, i) })).status);
		check('rate limit: wrong codes are refused, then counted out', statuses.slice(0, 5).every((s) => s === 403) && statuses.at(-1) === 429, statuses.join());
		const ctx = await browsers[1].newContext(pw.devices['iPhone 13']);
		const page = await ctx.newPage();
		await page.goto(`${BASE}/remote?${code}`);
		await page.fill('#remote-email', 'limited@example.org');
		await page.fill('#remote-name', 'Limited');
		await page.check('#remote-consent');
		await page.waitForFunction(() => !!document.querySelector('[name="cf-turnstile-response"]')?.value, null, { timeout: 30000 });
		await page.click('#remote-form button[type=submit]');
		await page.waitForSelector('#remote-result.error');
		check('rate limit: the page says so, and the right code does not get through', /Too many wrong class codes/.test(await page.innerText('#remote-result')) && !policyEmails().includes('limited@example.org'));
		if (SHOTS) await page.screenshot({ path: `${SHOTS}/webkit-8-rate-limit.png`, fullPage: true });
		await ctx.close();
	}
}

try {
	await run();
} catch (e) {
	failed++;
	console.error(e);
} finally {
	await stop();
}
console.log(failed ? `\n${failed} check(s) failed.` : '\nAll remote checks passed.');
process.exit(failed ? 1 : 0);
