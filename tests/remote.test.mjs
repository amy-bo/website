// Remote access (amybo.org/remote): the real src/remote/ code against an in-memory SQLite stand-in for D1 with every
// migration applied, emails caught by the dev outbox, and a fake Cloudflare API for the Access policy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { d1 } from './helpers/d1.mjs';

register('./helpers/ts-resolve.mjs', import.meta.url);
const core = await import('../src/remote/core.ts');
const access = await import('../src/remote/access.ts');
const server = await import('../src/remote/server.ts');

const MIGRATIONS = new URL('../eventsandeye/migrations/', import.meta.url);
const ACCOUNT = 'a'.repeat(32);
const APP = '11111111-2222-3333-4444-555555555555';
const ADMIN_APP_AUD = 'admin-aud-tag';
// Cloudflare's published Turnstile test keys (always passes, always fails) and a key for signing links in tests only.
const PASS = ['1x', '0'.repeat(31), 'AA'].join(''), FAIL = ['2x', '0'.repeat(31), 'AA'].join(''), LINK_KEY = 'unit-'.repeat(8);

function setup(extra = {}) {
	const DB = d1();
	for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) DB.raw.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
	return {
		DB, DEV_MODE: 'true', TOKEN_SECRET: LINK_KEY, TURNSTILE_SECRET_KEY: PASS,
		REGISTER_MIN_MS: '0', ADMIN_EMAILS: 'hello@amybo.org', SITE_URL: 'https://amybo.org', NOTIFY_EMAIL: 'hello@amybo.org', ACCESS_AUD: ADMIN_APP_AUD, ORG_NAME: 'AMYBO', ...extra,
	};
}
async function call(env, fn, body, method = 'POST') {
	const request = new Request('https://amybo.org/api/remote/x', { method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.1' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
	const res = await fn({ env, request, data: {} });
	return { status: res.status, data: await res.json() };
}
const outbox = (env, to) => env.DB.raw.prepare('SELECT to_addr, subject, text_body FROM dev_outbox WHERE to_addr = ? ORDER BY id').all(to);
const tokenIn = (text, purpose) => new RegExp(`/remote/${purpose}/\\?t=(\\S+)`).exec(text)?.[1];
const row = (env, email) => env.DB.raw.prepare('SELECT * FROM remote_applications WHERE email = ?').get(email);
const glasgow = (env) => env.DB.raw.prepare(`SELECT * FROM remote_experiments WHERE id = 1`).get();
// Public names are unique, so every other address gets its own.
const nameFor = (email) => (!email || email === 'sam@example.ac.uk' ? 'Sam Student' : email.replace(/@.*/, '').replace(/[^a-z0-9]/gi, ' ') + ' ' + email.replace(/.*@/, '').split('.')[0]);
const form = (over = {}) => ({ name: nameFor(over.email), email: 'sam@example.ac.uk', institution: 'University of Glasgow, Alternative Protein', experiment: 'other', experiment_other: 'Glasgow 2026', reason: 'To run the growth experiment from home.', consent: true, 'cf-turnstile-response': 'ok', ...over });

/** Applies and confirms; returns the application row. */
async function confirmed(env, email = 'sam@example.ac.uk') {
	assert.equal((await call(env, server.postApply, form({ email }))).status, 200);
	const t = tokenIn(outbox(env, email).at(-1).text_body, 'confirm');
	assert.equal((await call(env, server.postConfirm, { t })).status, 200);
	return row(env, email);
}

/** A fake Cloudflare API holding one Access application with a reusable policy. */
function fakeCloudflare({ hosts = ['remote.amybo.org'], aud = 'pi-aud', policies, appCount = 1 } = {}) {
	const state = {
		calls: [],
		policy: { id: 'pol-1', name: 'AMYBO remote: assigned people', decision: 'allow', reusable: true, app_count: appCount, uid: 'pol-1', created_at: 'x', updated_at: 'x',
			include: [{ email: { email: 'hello@amybo.org' } }, { email_domain: { domain: 'kept.example' } }], exclude: [], require: [{ login_method: { id: 'otp' } }], session_duration: '24h' },
	};
	const app = () => ({ id: APP, aud, domain: hosts[0], self_hosted_domains: hosts, destinations: hosts.map((h) => ({ type: 'public', uri: h })), policies: policies ?? [{ id: state.policy.id, name: state.policy.name, decision: 'allow', reusable: true }] });
	const ok = (result) => new Response(JSON.stringify({ success: true, result, errors: [] }), { headers: { 'content-type': 'application/json' } });
	globalThis.fetch = async (url, init = {}) => {
		const u = new URL(String(url));
		assert.equal(u.origin, 'https://api.cloudflare.com', `only Cloudflare's API is called, not ${u.origin}`);
		assert.equal(init.headers.authorization, 'Bearer cf-token');
		const path = u.pathname.replace(`/client/v4/accounts/${ACCOUNT}`, '');
		state.calls.push(`${init.method} ${path}`);
		if (init.method === 'GET' && path === `/access/apps/${APP}`) return ok(app());
		if (init.method === 'GET' && path === '/access/policies/pol-1') return ok(state.policy);
		if (init.method === 'POST' && path === `/access/apps/${APP}/revoke_tokens`) { state.revokedApp = (state.revokedApp ?? 0) + 1; return ok(null); }
		if (init.method === 'POST' && path === '/access/organizations/revoke_user') {
			if (state.noRevokePermission) return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 });
			(state.revokedUsers ??= []).push(JSON.parse(init.body).email); return ok(true);
		}
		if (init.method === 'GET' && path === '/access/users') return ok((state.users ?? []).filter((x) => x.email === u.searchParams.get('email')));
		if (init.method === 'DELETE' && path.startsWith('/access/users/')) { state.users = (state.users ?? []).filter((x) => x.id !== path.split('/').pop()); return ok({ id: path.split('/').pop() }); }
		if (init.method === 'PUT' && path === '/access/policies/pol-1') {
			const body = JSON.parse(init.body);
			state.lastPut = body;
			state.policy = { ...state.policy, ...body };
			return ok(state.policy);
		}
		return new Response(JSON.stringify({ success: false, errors: [{ code: 7003, message: 'not found' }] }), { status: 404 });
	};
	return state;
}
const apiEnv = (extra = {}) => setup({ CF_ACCESS_API_TOKEN: 'cf-token', CF_ACCOUNT_ID: ACCOUNT, ...extra });
const saveGlasgow = (env, over = {}) => {
	const e = glasgow(env);
	return call(env, server.postAdmin, { action: 'experiment.save', id: e.id, name: e.name, hostname: e.hostname, status: 'open', ends_on: '2099-12-18', access_app_id: '', offered: true, ...over });
};

test('the form: consent, a valid address and the required fields; only listed experiments', () => {
	assert.throws(() => core.checkApplication(form({ consent: false }), []), /agree to the log/);
	assert.throws(() => core.checkApplication(form({ email: 'nope' }), []), /valid email/);
	// Only an email address, a public name and consent are asked for now.
	assert.equal(core.checkApplication({ email: 'a@b.org', public_name: 'Ada L', consent: true }, [1]).wish_experiment_id, 1, 'one experiment on offer: that one');
	for (const bad of ['A', 'x'.repeat(25), 'a@b.org', '<b>Sam</b>', 'Sam\u0000', 'remote user 1a2b3c', 'AMYBO admin']) assert.throws(() => core.checkApplication(form({ name: bad }), []), /public name|reserved/, bad);
	assert.throws(() => core.checkApplication(form({ experiment: '7' }), [1]), /from the list/);
	const ok = core.checkApplication(form({ email: ' Sam@Example.AC.UK ', name: 'Sam\n Student', experiment: '1' }), [1]);
	assert.deepEqual([ok.email, ok.name, ok.wish_experiment_id], ['sam@example.ac.uk', 'Sam Student', 1]);
});

test('host names, dates and application ids are checked; two levels below the zone is warned about', () => {
	assert.equal(core.checkHostname('https://Remote-Glasgow.amybo.org/'), 'remote-glasgow.amybo.org');
	for (const bad of ['amybo.org', 'bad host.amybo.org', '-x.amybo.org', '']) assert.throws(() => core.checkHostname(bad), /host name/, bad);
	assert.equal(core.hostnameWarning('remote-glasgow.amybo.org'), null);
	assert.match(core.hostnameWarning('glasgow.remote.amybo.org'), /glasgow-remote\.amybo\.org/);
	assert.equal(core.checkDate('2026-12-18'), '2026-12-18');
	assert.throws(() => core.checkDate('2026-02-30'), /date/);
	assert.equal(core.checkAppId(APP.toUpperCase()), APP);
	assert.throws(() => core.checkAppId('../admin'), /Application ID/);
});

test('who is let in: the admins always; assigned people only while open and up to the last day (UK date)', () => {
	const admins = ['hello@amybo.org'];
	assert.deepEqual(core.allowList({ status: 'planned', ends_on: null }, ['b@x.org'], admins), admins);
	assert.deepEqual(core.allowList({ status: 'open', ends_on: null }, ['B@x.org', 'a@x.org'], admins), ['a@x.org', 'b@x.org', 'hello@amybo.org']);
	const lastDay = { status: 'open', ends_on: '2026-12-18' };
	assert.equal(core.letsPeopleIn(lastDay, new Date('2026-12-18T23:30:00Z')), true, '23:30 UTC is still the 18th in London in winter');
	assert.equal(core.letsPeopleIn(lastDay, new Date('2026-12-19T00:30:00Z')), false);
	assert.equal(core.letsPeopleIn({ status: 'closed', ends_on: null }), false);
});

test('the migration is idempotent and offers the Glasgow course on the form', async () => {
	const env = setup();
	env.DB.raw.exec(readFileSync(new URL('0014_remote_access.sql', MIGRATIONS), 'utf8'));
	env.DB.raw.exec(readFileSync(new URL('0015_remote_end_experiment.sql', MIGRATIONS), 'utf8'));
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM remote_experiments').get().n, 1);
	assert.equal(glasgow(env).hostname, 'remote.amybo.org', "renamed to Martin's names by 0015");
	const r = await call(env, server.getExperiments, undefined, 'GET');
	assert.deepEqual(r.data.experiments.map((e) => [e.name, e.status]), [['AEP remote users', 'planned']]);
	assert.ok(!('hostname' in r.data.experiments[0]), 'the public list does not give the Pi\'s address away');
});

test('applying: a confirm email, double opt-in, the organisers told only once it is confirmed', async () => {
	const env = setup();
	const r = await call(env, server.postApply, form({ experiment: String(glasgow(env).id) }));
	assert.deepEqual(r, { status: 200, data: { ok: true } });
	assert.equal(row(env, 'sam@example.ac.uk').status, 'unconfirmed');
	assert.equal(outbox(env, 'hello@amybo.org').length, 0, 'no notification for an unconfirmed address');
	const mail = outbox(env, 'sam@example.ac.uk');
	assert.equal(mail.length, 1);
	assert.match(mail[0].subject, /Confirm your AMYBO remote access application/);
	const t = tokenIn(mail[0].text_body, 'confirm');
	assert.ok(t);
	assert.equal((await call(env, server.postConfirm, { t: t + 'x' })).status, 404, 'a tampered link is refused');
	assert.equal((await call(env, server.postWithdraw, { t: t.replace(/\.[^.]+$/, '.AAAA') })).data.already, true, 'a forged withdraw link deletes nothing');
	assert.ok(row(env, 'sam@example.ac.uk'));
	const c = await call(env, server.postConfirm, { t });
	assert.deepEqual(c.data, { ok: true, already: false });
	assert.equal(row(env, 'sam@example.ac.uk').status, 'pending');
	const note = outbox(env, 'hello@amybo.org');
	assert.equal(note.length, 1);
	assert.match(note[0].text_body, /A new remote access application for AEP remote users is waiting/);
	assert.doesNotMatch(note[0].text_body + note[0].subject, /Sam|sam@|Glasgow, Alternative|growth experiment/, 'no personal details in the organisers\' mailbox');
	assert.equal((await call(env, server.postConfirm, { t })).data.already, true);
	// Applying again with a confirmed address: the same answer, nothing sent, nothing changed.
	assert.deepEqual((await call(env, server.postApply, form({ reason: 'changed' }))).data, { ok: true });
	assert.equal(outbox(env, 'sam@example.ac.uk').length, 1);
	assert.equal(row(env, 'sam@example.ac.uk').reason, 'To run the growth experiment from home.');
});

test('spam protection: honeypot, Turnstile with its own action, consent, and capped resends', async () => {
	const env = setup();
	assert.deepEqual((await call(env, server.postApply, form({ website: 'http://spam' }))).data, { ok: true });
	assert.equal(row(env, 'sam@example.ac.uk'), undefined, 'the honeypot stores nothing');
	assert.equal((await call(env, server.postApply, form({ 'cf-turnstile-response': '' }))).status, 403);
	assert.equal((await call(env, server.postApply, form({ consent: false }))).status, 400);
	assert.equal((await call(setup({ TURNSTILE_SECRET_KEY: FAIL }), server.postApply, form())).status, 403, 'a failing Turnstile check');
	for (let i = 0; i < 6; i++) await call(env, server.postApply, form());
	assert.equal(outbox(env, 'sam@example.ac.uk').length, 1 + core.MAX_RESENDS, 'an unconfirmed address gets a few confirm emails, then no more');
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM remote_applications').get().n, 1);
	const bad = await call(env, server.postApply, form({ email: 'x@y.org', experiment: '999' }));
	assert.equal(bad.status, 400);
	assert.equal(bad.data.field, 'experiment');
});

test('assigning without the Cloudflare API: the list to paste, and access links only once it is pasted', async () => {
	const env = setup();
	const app = await confirmed(env);
	const exp = glasgow(env);
	let r = await call(env, server.postAdmin, { action: 'application.assign', id: app.id, experiment_id: exp.id });
	assert.equal(r.status, 200);
	assert.equal(r.data.access.mode, 'manual');
	assert.deepEqual(r.data.access.emails, ['hello@amybo.org'], 'a planned experiment lets only the admins in');
	assert.equal(r.data.emailed, 0);
	r = await saveGlasgow(env);
	assert.deepEqual(r.data.access.emails, ['hello@amybo.org', 'sam@example.ac.uk']);
	assert.equal(r.data.access.inSync, false);
	r = await call(env, server.postAdmin, { action: 'experiment.email_links', id: exp.id });
	assert.equal(r.status, 409, 'no links until the policy has the new list');
	assert.equal((await call(env, server.postAdmin, { action: 'experiment.mark_synced', id: exp.id })).status, 200);
	r = await call(env, server.postAdmin, { action: 'experiment.email_links', id: exp.id });
	assert.equal(r.data.sent, 1);
	const mail = outbox(env, 'sam@example.ac.uk').at(-1);
	assert.match(mail.subject, /Your remote access: AEP remote users/);
	assert.match(mail.text_body, /https:\/\/remote\.amybo\.org\//);
	assert.match(mail.text_body, /under your public name, "Sam Student"/);
	assert.match(mail.text_body, /until the experiment ends, then delete them within 30 days/);
	assert.ok(tokenIn(mail.text_body, 'withdraw'), 'with a withdraw link');
	assert.equal((await call(env, server.postAdmin, { action: 'experiment.email_links', id: exp.id })).data.sent, 0, 'nobody is emailed twice');
	// Unconfirmed applications cannot be assigned.
	await call(env, server.postApply, form({ email: 'new@example.org' }));
	assert.equal((await call(env, server.postAdmin, { action: 'application.assign', id: row(env, 'new@example.org').id, experiment_id: exp.id })).status, 409);
});

test('with the Cloudflare API: the policy gets exactly the allow list, keeps its other settings, and the person is emailed', async () => {
	const cf = fakeCloudflare();
	const env = apiEnv();
	const app = await confirmed(env);
	const exp = glasgow(env);
	assert.equal((await saveGlasgow(env, { access_app_id: APP })).data.access.inSync, true);
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
	const r = await call(env, server.postAdmin, { action: 'application.assign', id: app.id, experiment_id: exp.id });
	assert.equal(r.data.access.mode, 'api');
	assert.equal(r.data.access.inSync, true);
	assert.deepEqual(r.data.access.others, ['email_domain'], 'other rules are reported');
	assert.equal(r.data.emailed, 1);
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org', 'sam@example.ac.uk']);
	assert.deepEqual(cf.lastPut.require, [{ login_method: { id: 'otp' } }], 'require rules kept');
	assert.equal(cf.lastPut.session_duration, '24h');
	assert.ok(cf.lastPut.include.some((x) => x.email_domain), 'non-email include rules kept');
	for (const k of ['id', 'uid', 'created_at', 'updated_at', 'app_count', 'reusable']) assert.ok(!(k in cf.lastPut), `read-only ${k} not sent`);
	assert.match(outbox(env, 'sam@example.ac.uk').at(-1).subject, /Your remote access/);
	// Unassign, reject, withdraw: each takes them off at once.
	await call(env, server.postAdmin, { action: 'application.unassign', id: app.id });
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
	await call(env, server.postAdmin, { action: 'application.assign', id: app.id, experiment_id: exp.id });
	await call(env, server.postAdmin, { action: 'application.reject', id: app.id });
	assert.equal(row(env, 'sam@example.ac.uk').status, 'rejected');
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
	await call(env, server.postAdmin, { action: 'application.assign', id: app.id, experiment_id: exp.id });
	const t = tokenIn(outbox(env, 'sam@example.ac.uk').at(-1).text_body, 'withdraw');
	assert.deepEqual((await call(env, server.postWithdraw, { t })).data, { ok: true, already: false });
	assert.equal(row(env, 'sam@example.ac.uk'), undefined, 'withdrawing deletes the application');
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
	// Closing the experiment leaves only the admins.
	await call(env, server.postAdmin, { action: 'application.assign', id: (await confirmed(env, 'two@example.org')).id, experiment_id: exp.id });
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org', 'two@example.org']);
	await saveGlasgow(env, { access_app_id: APP, status: 'closed' });
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
});

test('the sync refuses the admin pages\' application, an application for another host, and a shared policy', async () => {
	const env = apiEnv();
	const exp = glasgow(env);
	fakeCloudflare({ aud: ADMIN_APP_AUD });
	let r = await saveGlasgow(env, { access_app_id: APP });
	assert.match(r.data.access.error, /admin pages/);
	fakeCloudflare({ hosts: ['other.amybo.org'] });
	r = await call(env, server.postAdmin, { action: 'experiment.sync', id: exp.id });
	assert.match(r.data.access.error, /protects other\.amybo\.org, not remote\.amybo\.org/);
	let cf = fakeCloudflare({ appCount: 3 });
	r = await call(env, server.postAdmin, { action: 'experiment.sync', id: exp.id });
	assert.match(r.data.access.error, /used by 3 applications/);
	assert.ok(!cf.calls.some((c) => c.startsWith('PUT')), 'nothing written');
	cf = fakeCloudflare({ policies: [{ id: 'p1', name: 'One', decision: 'allow' }, { id: 'p2', name: 'Two', decision: 'allow' }] });
	r = await call(env, server.postAdmin, { action: 'experiment.sync', id: exp.id });
	assert.match(r.data.access.error, /name the one for this experiment "AMYBO remote"/);
	assert.match(glasgow(env).sync_error, /AMYBO remote/, 'the failure is shown on the admin page');
	const noAudit = await call(apiEnv({ CF_ACCOUNT_ID: 'bad' }), server.postAdmin, { action: 'experiment.sync', id: exp.id });
	assert.equal(noAudit.data.access.mode, 'manual', 'without a valid account id nothing is sent');
});

const count = (env, sql = 'SELECT COUNT(*) AS n FROM remote_applications') => env.DB.raw.prepare(sql).get().n;
const everything = (env) => JSON.stringify([env.DB.raw.prepare('SELECT * FROM remote_applications').all(), env.DB.raw.prepare('SELECT * FROM remote_experiments').all(), env.DB.raw.prepare('SELECT * FROM remote_experiment_records').all()]);

test('End experiment: every application and address deleted, off the policy, signed out, out of Cloudflare; only counts kept', async () => {
	const cf = fakeCloudflare();
	const env = apiEnv();
	const exp = glasgow(env);
	await saveGlasgow(env, { access_app_id: APP });
	for (const e of ['sam@example.ac.uk', 'two@example.org']) await call(env, server.postAdmin, { action: 'application.assign', id: (await confirmed(env, e)).id, experiment_id: exp.id });
	await call(env, server.postAdmin, { action: 'application.reject', id: (await confirmed(env, 'no@example.org')).id });
	env.DB.raw.prepare('UPDATE remote_applications SET wish_experiment_id = ? WHERE email = ?').run(exp.id, 'no@example.org');
	await call(env, server.postApply, form({ email: 'waiting@example.org', experiment: String(exp.id) }));
	await call(env, server.postApply, form({ email: 'elsewhere@example.org', name: 'Other Person', institution: 'Elsewhere', reason: 'Other' }));
	cf.users = [{ id: 'u1', email: 'sam@example.ac.uk' }, { id: 'u2', email: 'two@example.org' }, { id: 'u0', email: 'hello@amybo.org' }];
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org', 'sam@example.ac.uk', 'two@example.org']);

	assert.equal((await call(env, server.postAdmin, { action: 'experiment.end', id: exp.id })).status, 400, 'needs the confirmation');
	const r = await call(env, server.postAdmin, { action: 'experiment.end', id: exp.id, confirm: true });
	assert.equal(r.status, 200);
	assert.deepEqual(r.data.counts, { applications: 3, assigned: 2, rejected: 1, unconfirmed: 1 });
	assert.equal(r.data.sessionsRevoked, true);
	assert.deepEqual(r.data.steps, [], 'nothing left to do by hand');
	assert.deepEqual(r.data.removeByHand, []);
	// (1) the database: no address or personal detail of anyone in this experiment, only the counts.
	const db = everything(env);
	for (const x of ['sam@', 'two@', 'no@', 'waiting@', 'Sam Student', 'University of Glasgow', 'growth experiment']) assert.ok(!db.includes(x), `${x} is gone from the database`);
	assert.equal(count(env), 1, 'an application linked to no experiment is not this experiment\'s');
	assert.equal(row(env, 'elsewhere@example.org').status, 'unconfirmed');
	assert.equal(glasgow(env).status, 'closed');
	assert.equal(glasgow(env).offered, 0);
	assert.equal(count(env, 'SELECT COUNT(*) AS n FROM remote_experiment_records'), 1);
	// (2) the policy: only the admins. (3) signed out of the app, revoked and deleted as users; the admin kept.
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
	assert.equal(cf.revokedApp, 1);
	assert.deepEqual(cf.revokedUsers.sort(), ['sam@example.ac.uk', 'two@example.org']);
	assert.deepEqual(cf.users, [{ id: 'u0', email: 'hello@amybo.org' }]);
	assert.ok(!cf.calls.some((c) => c.includes('hello%40amybo.org')), 'the admin is never revoked or deleted');
	// Closed: nobody can be assigned to it again until it is reopened.
	await confirmed(env, 'late@example.org');
	assert.equal((await call(env, server.postAdmin, { action: 'application.assign', id: row(env, 'late@example.org').id, experiment_id: exp.id })).status, 409);
});

test('End experiment without the API: the exact addresses to remove, shown once and not stored', async () => {
	const env = setup();
	const exp = glasgow(env);
	await saveGlasgow(env);
	await call(env, server.postAdmin, { action: 'application.assign', id: (await confirmed(env)).id, experiment_id: exp.id });
	await call(env, server.postAdmin, { action: 'experiment.mark_synced', id: exp.id });
	const r = await call(env, server.postAdmin, { action: 'experiment.end', id: exp.id, confirm: true });
	assert.deepEqual(r.data.removeByHand, ['sam@example.ac.uk']);
	assert.equal(r.data.sessionsRevoked, false);
	assert.match(r.data.steps.join(' '), /set the Emails to only: hello@amybo\.org/);
	assert.match(r.data.steps.join(' '), /My Team → Users/);
	assert.match(r.data.steps.join(' '), /Revoke existing tokens/);
	assert.ok(!everything(env).includes('sam@'), 'the address is only in the reply');
});

test('with the API, unassigning or withdrawing also signs the person out and removes them from Cloudflare', async () => {
	const cf = fakeCloudflare();
	const env = apiEnv();
	const exp = glasgow(env);
	await saveGlasgow(env, { access_app_id: APP });
	const app = await confirmed(env);
	await call(env, server.postAdmin, { action: 'application.assign', id: app.id, experiment_id: exp.id });
	cf.users = [{ id: 'u1', email: 'sam@example.ac.uk' }];
	const r = await call(env, server.postAdmin, { action: 'application.unassign', id: app.id });
	assert.deepEqual(r.data.cloudflare, [{ email: 'sam@example.ac.uk', revoked: true, removed: true }]);
	assert.deepEqual(cf.users, []);
	// A token without the user permissions: the policy still updates, and what failed is said.
	cf.noRevokePermission = true;
	await call(env, server.postAdmin, { action: 'application.assign', id: app.id, experiment_id: exp.id });
	const t = await call(env, server.postAdmin, { action: 'application.reject', id: app.id });
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
	assert.equal(t.data.cloudflare[0].revoked, false);
	assert.equal(t.data.cloudflare[0].removed, true);
	assert.match(t.data.cloudflare[0].error, /403/);
});

test('deletion: experiments end by themselves the day after their last day (UK date); unconfirmed after 3 days; unlinked after 180', async () => {
	const cf = fakeCloudflare();
	const env = apiEnv();
	const exp = glasgow(env);
	await saveGlasgow(env, { access_app_id: APP, ends_on: '2026-12-18' });
	await call(env, server.postAdmin, { action: 'application.assign', id: (await confirmed(env)).id, experiment_id: exp.id });
	await call(env, server.postApply, form({ email: 'late@example.org' }));
	env.DB.raw.prepare(`UPDATE remote_applications SET created_at = '2026-12-01T00:00:00Z' WHERE email = 'late@example.org'`).run();
	await call(env, server.postApply, form({ email: 'nocourse@example.org' }));
	env.DB.raw.prepare(`UPDATE remote_applications SET status = 'pending', wish_experiment_id = NULL, created_at = '2026-07-01T00:00:00Z' WHERE email = 'nocourse@example.org'`).run();
	assert.equal(core.deleteFrom(row(env, 'sam@example.ac.uk'), glasgow(env)), '2026-12-19');

	let r = await server.purge(env, new Date('2026-12-10T12:00:00Z'));
	assert.deepEqual([r.ended, r.unconfirmed, r.unlinked], [0, 1, 0]);
	assert.ok(row(env, 'sam@example.ac.uk'));
	r = await server.purge(env, new Date('2026-12-18T23:30:00Z'));
	assert.equal(r.ended, 0, 'still the 18th in London');
	r = await server.purge(env, new Date('2026-12-19T00:30:00Z'));
	assert.equal(r.ended, 1);
	assert.equal(row(env, 'sam@example.ac.uk'), undefined);
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
	assert.equal(env.DB.raw.prepare('SELECT ended_by FROM remote_experiment_records').get().ended_by, 'automatic');
	// Nothing to do by hand, so no email to the organisers about it.
	assert.equal(outbox(env, 'hello@amybo.org').filter((m) => /has ended/.test(m.subject)).length, 0);
	assert.equal((await server.purge(env, new Date('2026-12-20T00:30:00Z'))).ended, 0, 'ended once');
	assert.ok(row(env, 'nocourse@example.org'));
	r = await server.purge(env, new Date('2026-12-29T12:00:00Z'));
	assert.equal(r.unlinked, 1, 'the application linked to no experiment, 180 days on');
	assert.equal(count(env), 0);
});

test('an automatic end without the API emails the organisers what to do, with no addresses in it', async () => {
	const env = setup();
	const exp = glasgow(env);
	await saveGlasgow(env, { ends_on: '2026-12-18' });
	await call(env, server.postAdmin, { action: 'application.assign', id: (await confirmed(env)).id, experiment_id: exp.id });
	await server.purge(env, new Date('2026-12-19T12:00:00Z'));
	const m = outbox(env, 'hello@amybo.org').find((x) => /has ended/.test(x.subject));
	assert.ok(m);
	assert.match(m.text_body, /1 person\(s\) to remove from Zero Trust/);
	assert.doesNotMatch(m.text_body, /sam@/);
});

test('links in emails cannot be reused across purposes or with Events&I', async () => {
	const env = setup();
	const t = await server.makeToken(env, 'confirm', 'abcdefghijklmnopqrstuv');
	assert.equal(await server.readToken(env, 'confirm', t), 'abcdefghijklmnopqrstuv');
	assert.equal(await server.readToken(env, 'withdraw', t), null);
	const { makeToken: eventsToken } = await import('../eventsandeye/src/tokens.ts');
	assert.equal(await server.readToken(env, 'confirm', await eventsToken(env, 'confirm', 'abcdefghijklmnopqrstuv')), null);
	assert.equal(await server.readToken(env, 'confirm', t, Date.now() + 4 * 86400_000), null, 'confirm links last 3 days');
});

test('admin actions are checked', async () => {
	const env = setup();
	const exp = glasgow(env);
	assert.equal((await call(env, server.postAdmin, { action: 'nope' })).status, 400);
	assert.equal((await call(env, server.postAdmin, { action: 'experiment.save', name: 'Two', hostname: exp.hostname, status: 'open' })).status, 409, 'one experiment per address');
	assert.equal((await call(env, server.postAdmin, { action: 'experiment.save', name: 'Two', hostname: 'two.amybo.org', status: 'maybe' })).status, 400);
	const r = await call(env, server.postAdmin, { action: 'experiment.save', name: 'Two', hostname: 'two.amybo.org', status: 'open', ends_on: '2027-01-31', offered: false });
	assert.equal(r.status, 200);
	assert.deepEqual((await call(env, server.getExperiments, undefined, 'GET')).data.experiments.map((e) => e.name), ['AEP remote users'], 'not offered on the form');
	assert.equal((await call(env, server.postAdmin, { action: 'application.assign', id: 'missing', experiment_id: exp.id })).status, 404);
});

// ---------- class codes, public names, the cookie ----------

async function callFrom(env, fn, body, ip = '192.0.2.1', cookie = '') {
	const request = new Request('https://amybo.org/api/remote/x', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
	const res = await fn({ env, request, data: {} });
	return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie') };
}
const join = (over = {}) => ({ email: 'ada@example.ac.uk', public_name: 'Ada L', consent: true, supervisor: true, 'cf-turnstile-response': 'ok', ...over });
async function withCode(env, over = {}) {
	const r = await call(env, server.postAdmin, { action: 'code.create', id: glasgow(env).id, ...over });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	return r.data.code;
}

test('class codes: 8 random characters from A–Z and 0–9; codes from links are tidied', () => {
	const seen = new Set();
	for (let i = 0; i < 500; i++) { const c = core.newClassCode(); assert.match(c, /^[A-Z0-9]{8}$/); seen.add(c); }
	assert.equal(seen.size, 500, 'no repeats in 500 draws');
	const chars = new Set([...seen].join(''));
	assert.equal(chars.size, 36, 'every character is used');
	assert.equal(core.cleanCode(' gj06-mu01 '), 'GJ06MU01');
	assert.equal(core.cleanCode('abc'), '');
	assert.equal(core.cleanCode(undefined), '');
});

test('a class code signs people up at once: on the Access policy, emailed the link, no approval; the answer never changes for a known address', async () => {
	const cf = fakeCloudflare();
	const env = apiEnv();
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	let r = await callFrom(env, server.postJoin, join({ code: code.toLowerCase() }));
	assert.deepEqual([r.status, r.data.ok, r.data.joined, r.data.ready, r.data.url], [200, true, true, true, 'https://remote.amybo.org/']);
	assert.equal(r.cookie, null, 'no cookie unless the person asked for it');
	const app = row(env, 'ada@example.ac.uk');
	assert.deepEqual([app.status, app.experiment_id, app.public_name, app.name_key, app.via_code, app.institution, app.reason], ['approved', 1, 'Ada L', 'ada l', code, '', '']);
	assert.deepEqual(access.emailsOf(cf.policy.include), ['ada@example.ac.uk', 'hello@amybo.org']);
	assert.deepEqual(cf.lastPut.include[0], { email_domain: { domain: 'kept.example' } }, 'rules that are not single emails are sent back as they were');
	assert.equal(cf.lastPut.id, undefined, 'read-only fields are not sent back');
	const mail = outbox(env, 'ada@example.ac.uk').at(-1);
	assert.match(mail.text_body, /public name, "Ada L"/);
	assert.match(mail.text_body, /\/remote\/withdraw\/\?t=/);
	assert.doesNotMatch(outbox(env, 'hello@amybo.org').map((m) => m.subject).join(), /application/, 'nothing for the organiser to approve');

	// The same address again, with another name: the same answer, and the name in use is kept.
	r = await callFrom(env, server.postJoin, join({ code, public_name: 'Somebody Else' }));
	assert.deepEqual([r.status, r.data.joined, r.data.ready], [200, true, true]);
	assert.equal(row(env, 'ada@example.ac.uk').public_name, 'Ada L');
	assert.equal(outbox(env, 'ada@example.ac.uk').length, 1, 'and no second email');

	// A second person: both on the policy.
	r = await callFrom(env, server.postJoin, join({ code, email: 'bo@example.org', public_name: 'Bo' }));
	assert.equal(r.status, 200);
	assert.deepEqual(access.emailsOf(cf.policy.include), ['ada@example.ac.uk', 'bo@example.org', 'hello@amybo.org']);
	assert.equal(glasgow(env).synced_emails, JSON.stringify(['ada@example.ac.uk', 'bo@example.org', 'hello@amybo.org']));
});

test('a duplicate public name is refused, whatever its case; names are 2 to 24 plain characters', async () => {
	fakeCloudflare();
	const env = apiEnv();
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	assert.equal((await callFrom(env, server.postJoin, join({ code }))).status, 200);
	let r = await callFrom(env, server.postJoin, join({ code, email: 'other@example.org', public_name: 'ADA  l' }));
	assert.deepEqual([r.status, r.data.field], [409, 'public_name']);
	assert.match(r.data.error, /already taken/);
	assert.equal(row(env, 'other@example.org'), undefined);
	for (const bad of ['A', 'x'.repeat(25), 'ada@example.org', '<i>Ada</i>', 'remote user 123abc']) {
		r = await callFrom(env, server.postJoin, join({ code, email: 'other@example.org', public_name: bad }));
		assert.deepEqual([r.status, r.data.field], [400, 'public_name'], bad);
	}
	// The same rule without a code (an application for approval by hand).
	r = await callFrom(env, server.postApply, join({ email: 'third@example.org', public_name: 'ada l' }));
	assert.deepEqual([r.status, r.data.field], [409, 'public_name']);
	r = await callFrom(env, server.postApply, join({ email: 'third@example.org', public_name: 'Cy' }));
	assert.equal(r.status, 200);
	assert.deepEqual([row(env, 'third@example.org').status, row(env, 'third@example.org').public_name, row(env, 'third@example.org').wish_experiment_id], ['unconfirmed', 'Cy', 1]);
});

test('a wrong, revoked or expired code, or a closed experiment, signs nobody up; consent is needed', async () => {
	fakeCloudflare();
	const env = apiEnv();
	await saveGlasgow(env, { access_app_id: APP });
	const old = await withCode(env);
	const code = await withCode(env, { expires_on: '2099-01-01' });
	assert.notEqual(old, code);
	const codes = env.DB.raw.prepare('SELECT * FROM remote_class_codes ORDER BY created_at').all();
	assert.equal(codes.filter((c) => !c.revoked_at).length, 1, 'a new code revokes the one before');
	assert.equal(codes.find((c) => c.code === old).expires_on, '2099-12-18', 'the expiry defaults to the last day of the course');
	for (const bad of ['ZZZZ9999', old, '']) {
		const r = await callFrom(env, bad ? server.postJoin : server.postJoin, join({ code: bad || 'NOTACODE' }), `198.51.100.${bad.length}`);
		assert.deepEqual([r.status, r.data.field], [403, 'code'], bad);
	}
	assert.equal((await callFrom(env, server.postJoin, join({ code, consent: false }))).status, 400);
	env.DB.raw.prepare(`UPDATE remote_class_codes SET expires_on = '2020-01-01' WHERE code = ?`).run(code);
	assert.equal((await callFrom(env, server.postJoin, join({ code }), '198.51.100.9')).status, 403, 'expired');
	env.DB.raw.prepare(`UPDATE remote_class_codes SET expires_on = '2099-01-01' WHERE code = ?`).run(code);
	await saveGlasgow(env, { access_app_id: APP, status: 'planned' });
	assert.equal((await callFrom(env, server.postJoin, join({ code }), '198.51.100.10')).status, 403, 'the experiment is not open');
	await saveGlasgow(env, { access_app_id: APP });
	assert.equal((await call(env, server.postAdmin, { action: 'code.revoke', code })).status, 200);
	assert.equal((await callFrom(env, server.postJoin, join({ code }), '198.51.100.11')).status, 403, 'revoked');
	assert.equal(row(env, 'ada@example.ac.uk'), undefined);
	assert.equal((await call(env, server.postAdmin, { action: 'code.create', id: 1, expires_on: '2020-01-01' })).status, 400, 'a last day in the past');
});

test('wrong codes are rate-limited per address and overall; a right code is then refused too; only a keyed hash is stored', async () => {
	fakeCloudflare();
	const env = apiEnv();
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	for (let i = 0; i < core.MAX_BAD_CODES_PER_IP; i++) assert.equal((await callFrom(env, server.postJoin, join({ code: 'WRONG' + String(i).padStart(3, '0') }), '203.0.113.5')).status, 403);
	let r = await callFrom(env, server.postJoin, join({ code }), '203.0.113.5');
	assert.deepEqual([r.status, r.data.field], [429, 'code']);
	assert.equal(row(env, 'ada@example.ac.uk'), undefined, 'even the right code, from that address');
	assert.equal((await callFrom(env, server.postJoin, join({ code }), '203.0.113.6')).status, 200, 'the rest of the lecture room (other addresses) still signs up');
	const stored = env.DB.raw.prepare('SELECT * FROM remote_join_attempts').all();
	assert.equal(stored.length, core.MAX_BAD_CODES_PER_IP, 'only wrong codes are counted');
	assert.ok(stored.every((s) => !s.ip_key.includes('203.0.113')), 'never the address itself');
	// Everyone together.
	const ins = env.DB.raw.prepare('INSERT INTO remote_join_attempts (ip_key, at) VALUES (?, ?)');
	for (let i = 0; i < core.MAX_BAD_CODES_PER_HOUR; i++) ins.run(`k${i}`, new Date().toISOString());
	r = await callFrom(env, server.postJoin, join({ code, email: 'bo@example.org', public_name: 'Bo' }), '203.0.113.7');
	assert.equal(r.status, 429);
	// An hour later they count no more, and the cron Worker deletes them after a day.
	env.DB.raw.prepare(`UPDATE remote_join_attempts SET at = ?`).run(new Date(Date.now() - 2 * 3600e3).toISOString());
	assert.equal((await callFrom(env, server.postJoin, join({ code, email: 'bo@example.org', public_name: 'Bo' }), '203.0.113.5')).status, 200);
	await server.purge(env, new Date(Date.now() + 2 * 864e5));
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM remote_join_attempts').get().n, 0);
});

test('many people signing up at once: the last write to the Access policy is the full list', async () => {
	const cf = fakeCloudflare();
	const env = apiEnv();
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	const people = Array.from({ length: 12 }, (_, i) => ({ email: `s${i}@example.org`, public_name: `Student ${i}` }));
	const rs = await Promise.all(people.map((p, i) => callFrom(env, server.postJoin, join({ code, ...p }), `203.0.113.${i}`)));
	assert.ok(rs.every((r) => r.status === 200 && r.data.ready));
	const want = ['hello@amybo.org', ...people.map((p) => p.email)].sort();
	assert.deepEqual(access.emailsOf(cf.policy.include), want);
	assert.equal(glasgow(env).synced_emails, JSON.stringify(want));
});

test('the cookie: only when asked for; with it /remote goes straight to the bioreactor; ?form and an ended experiment show the page', async () => {
	fakeCloudflare();
	const env = apiEnv({ DEV_MODE: 'false', RESEND_API_KEY: '' });
	env.DEV_MODE = 'true';
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	let r = await callFrom(env, server.postJoin, join({ code, remember: true }));
	assert.match(r.cookie, /^amybo_remote=1; Max-Age=\d+; Path=\/remote; SameSite=Lax$/);
	const seconds = Number(/Max-Age=(\d+)/.exec(r.cookie)[1]);
	assert.ok(seconds <= core.REMEMBER_DAYS * 86400 && seconds > 86400);
	assert.match((await callFrom({ ...env, DEV_MODE: 'false' }, server.postRemember, { remember: true })).cookie, /; Secure$/, 'Secure on the live site');

	const gate = async (path, cookie) => server.remoteGate({ env, request: new Request(`https://amybo.org${path}`, { headers: cookie ? { cookie } : {} }), next: async () => new Response('the page', { headers: { 'content-type': 'text/html' } }) });
	let res = await gate('/remote/', 'other=1; amybo_remote=1');
	assert.deepEqual([res.status, res.headers.get('location'), res.headers.get('cache-control')], [302, 'https://remote.amybo.org/', 'no-store']);
	assert.equal((await gate(`/remote?${code}`, 'amybo_remote=1')).status, 302, 'a returning visit by the class link too');
	assert.equal(await (await gate('/remote/')).text(), 'the page', 'no cookie: the page');
	assert.equal(await (await gate('/remote/?form', 'amybo_remote=1')).text(), 'the page');
	assert.equal(await (await gate('/remote/', 'amybo_remote=https://evil.example')).text(), 'the page', 'the cookie holds only a number; the address comes from the database');
	assert.equal((await gate('/remote/', 'amybo_remote=999')).status, 200);

	// Consent later, from the sign-in step; and forgetting.
	r = await callFrom(env, server.postRemember, { remember: true });
	assert.deepEqual([r.data.url, /^amybo_remote=1; /.test(r.cookie)], ['https://remote.amybo.org/', true]);
	r = await callFrom(env, server.postRemember, { remember: false });
	assert.match(r.cookie, /^amybo_remote=; Max-Age=0; /);

	// The experiment ends: the page again, and the cookie is cleared.
	await call(env, server.postAdmin, { action: 'experiment.end', id: 1, confirm: true });
	res = await gate('/remote/', 'amybo_remote=1');
	assert.equal(res.status, 200);
	assert.match(res.headers.get('set-cookie'), /^amybo_remote=; Max-Age=0/);
	assert.equal((await callFrom(env, server.postRemember, { remember: true })).status, 409);
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM remote_class_codes').get().n, 0, 'ending the experiment deletes its codes');
	assert.equal(glasgow(env).ends_on <= core.ukToday(), true, 'ended early: today is its last day, so records go 30 days from now');
});

test('removing someone who signed up by code takes them off the policy and stops them signing up again; an earlier application is settled by the code', async () => {
	const cf = fakeCloudflare();
	const env = apiEnv();
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	await callFrom(env, server.postJoin, join({ code }));
	const r = await call(env, server.postAdmin, { action: 'application.reject', id: row(env, 'ada@example.ac.uk').id });
	assert.equal(r.status, 200);
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org']);
	assert.deepEqual(cf.revokedUsers, ['ada@example.ac.uk']);
	const again = await callFrom(env, server.postJoin, join({ code }));
	assert.equal(again.status, 200, 'the same answer');
	assert.equal(row(env, 'ada@example.ac.uk').status, 'rejected');
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org'], 'but still not let in');
	// Applied without a code, confirmed, waiting: then the code arrives.
	const waiting = await confirmed(env, 'wait@example.org');
	assert.equal(waiting.status, 'pending');
	await callFrom(env, server.postJoin, join({ code, email: 'wait@example.org', public_name: 'Wait No More' }));
	assert.deepEqual([row(env, 'wait@example.org').status, row(env, 'wait@example.org').public_name, row(env, 'wait@example.org').id], ['approved', 'Wait No More', waiting.id]);
	assert.deepEqual(access.emailsOf(cf.policy.include), ['hello@amybo.org', 'wait@example.org']);
});

test('the admin page: its script parses; the class code with its link and QR code; who signed up; the sync line', async () => {
	fakeCloudflare();
	const env = apiEnv();
	const adminPage = await import('../functions/admin/remote/index.ts');
	const render = async () => (await adminPage.onRequestGet({ env, request: new Request('https://amybo.org/admin/remote/'), data: {} })).text();
	let html = await render();
	assert.match(html, /id="sync" class="bad">Access policy NOT in sync for: AEP remote users/);
	assert.match(html, /No live code/);
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	await callFrom(env, server.postJoin, join({ code }));
	html = await render();
	// A line break inside a quoted string once stopped every button on this page: the script must parse.
	const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
	assert.doesNotThrow(() => new Function(script));
	assert.match(html, /id="sync" class="ok">Access policy in sync/);
	assert.ok(html.includes(`<b class="big">${code}</b>`));
	assert.ok(html.includes(`value="https://amy.bo/remote?${code}"`), 'the short link on the live site');
	assert.match(html, /<div class="qr"><svg /);
	assert.match(html, /<b>Ada L<\/b><\/td><td data-l="Email">ada@example\.ac\.uk/);
	assert.match(html, /1 signed up with it/);
	assert.match(html, /data-act="application\.reject"[^>]*>Remove</);
	assert.match(html, /data-act="code\.revoke"/);
});

test('sharing with the course supervisor: a second box, required or optional per class code; the consent is recorded with its time', async () => {
	fakeCloudflare();
	const env = apiEnv();
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	assert.equal(env.DB.raw.prepare('SELECT require_supervisor FROM remote_class_codes WHERE code = ?').get(code).require_supervisor, 1, 'required unless the organiser says otherwise');
	let r = await callFrom(env, server.postJoin, join({ code, supervisor: false }));
	assert.deepEqual([r.status, r.data.field], [400, 'supervisor']);
	assert.match(r.data.error, /second box/);
	assert.doesNotMatch(r.data.error, /Jed|Martin/, 'nobody is named');
	assert.equal(row(env, 'ada@example.ac.uk'), undefined);
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM remote_join_attempts').get().n, 0, 'not counted as a wrong code');
	r = await callFrom(env, server.postJoin, join({ code }));
	assert.equal(r.status, 200);
	assert.match(row(env, 'ada@example.ac.uk').supervisor_consent_at, /^20\d\d-/);
	// Optional: by the organiser's switch on the live code, or when the code is made.
	assert.equal((await call(env, server.postAdmin, { action: 'code.supervisor', code, required: false })).status, 200);
	r = await callFrom(env, server.postJoin, join({ code, email: 'bo@example.org', public_name: 'Bo', supervisor: false }));
	assert.equal(r.status, 200);
	assert.equal(row(env, 'bo@example.org').supervisor_consent_at, null);
	const optional = await withCode(env, { require_supervisor: false });
	assert.equal(env.DB.raw.prepare('SELECT require_supervisor FROM remote_class_codes WHERE code = ?').get(optional).require_supervisor, 0);
	// Without a code it is always optional, and recorded when given.
	await callFrom(env, server.postApply, join({ email: 'cy@example.org', public_name: 'Cy', supervisor: false }));
	await callFrom(env, server.postApply, join({ email: 'di@example.org', public_name: 'Di' }));
	assert.equal(row(env, 'cy@example.org').supervisor_consent_at, null);
	assert.ok(row(env, 'di@example.org').supervisor_consent_at);
	const adminPage = await import('../functions/admin/remote/index.ts');
	const html = await (await adminPage.onRequestGet({ env, request: new Request('https://amybo.org/admin/remote/'), data: {} })).text();
	assert.match(html, /the box is <b>optional<\/b>/);
	assert.match(html, /csv=supervisor&amp;experiment=1" download>Export for the supervisor \(CSV\)<\/a>: only the 1 who agreed/);
	assert.doesNotThrow(() => new Function(/<script>([\s\S]*)<\/script>/.exec(html)[1]));
});

test('signing up with a class code never depends on the spam check: no token, or a token Turnstile refuses, still signs up; without a code it is still needed', async () => {
	fakeCloudflare();
	// The secret that refuses every token stands for a spam check that did not load, finish or pass in the browser.
	const env = apiEnv({ TURNSTILE_SECRET_KEY: FAIL });
	await saveGlasgow(env, { access_app_id: APP });
	const code = await withCode(env);
	const { 'cf-turnstile-response': _token, ...noToken } = join({ code });
	let r = await callFrom(env, server.postJoin, noToken);
	assert.deepEqual([r.status, r.data.joined, r.data.ready], [200, true, true]);
	r = await callFrom(env, server.postJoin, join({ code, email: 'bo@example.org', public_name: 'Bo' }));
	assert.equal(r.status, 200, 'a refused token');
	assert.equal(row(env, 'bo@example.org').status, 'approved');
	// A wrong code is still refused and counted, with or without a token.
	assert.equal((await callFrom(env, server.postJoin, { ...noToken, code: 'WRONG123', email: 'x@example.org', public_name: 'Xx' })).status, 403);
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM remote_join_attempts').get().n, 1);
	// Without a code (an application for approval by hand) the spam check still applies, and the message says what to do.
	r = await callFrom(env, server.postApply, join({ email: 'cy@example.org', public_name: 'Cy' }));
	assert.equal(r.status, 403);
	assert.match(r.data.error, /Wait for the tick/);
	assert.equal(row(env, 'cy@example.org'), undefined);
});
