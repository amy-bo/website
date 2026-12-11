// Remote access activity (src/remote/activity.ts): the Pis' action records, their deletion, and the admin page, against
// the in-memory D1 stand-in with every migration applied and a fake Cloudflare API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { d1 } from './helpers/d1.mjs';

register('./helpers/ts-resolve.mjs', import.meta.url);
const activity = await import('../src/remote/activity.ts');
const server = await import('../src/remote/server.ts');

const MIGRATIONS = new URL('../eventsandeye/migrations/', import.meta.url);
const ACCOUNT = 'a'.repeat(32);
const APP = '11111111-2222-3333-4444-555555555555';
const TOKEN = 'pi-audit-token-'.repeat(4);
const HASH = createHash('sha256').update(TOKEN).digest('hex');

function setup(extra = {}) {
	const DB = d1();
	for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) DB.raw.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
	DB.raw.prepare(`UPDATE remote_experiments SET access_app_id = ?, ends_on = '2026-12-18' WHERE id = 1`).run(APP);
	return { DB, DEV_MODE: 'true', ADMIN_EMAILS: 'hello@amybo.org', SITE_URL: 'https://amybo.org', REMOTE_AUDIT_TOKEN_SHA256: HASH, ...extra };
}
async function post(env, body, token = TOKEN) {
	const request = new Request('https://amybo.org/api/remote/actions', { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'amybo-remote-audit/1', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
	const res = await activity.postActions({ env, request, data: {} });
	return { status: res.status, data: await res.json() };
}
const act = (over = {}) => ({ hostname: 'remote.amybo.org', email: 'Sam@Example.ac.uk', at: new Date().toISOString(), method: 'PATCH', path: '/api/workers/mn01/jobs/update/job_name/electrolysis/experiments/exp1', summary: 'set Electrolysis Power to 3.5 on mn01', unit: 'mn01', experiment: 'exp1', status: 200, verified: true, ...over });
const rows = (env) => env.DB.raw.prepare('SELECT * FROM remote_actions ORDER BY id').all();

test('the migration adds remote_actions and is idempotent', () => {
	const env = setup();
	env.DB.raw.exec(readFileSync(new URL('0016_remote_actions.sql', MIGRATIONS), 'utf8'));
	assert.equal(rows(env).length, 0);
});

test('a Pi records actions with its token; anything else is refused', async () => {
	const env = setup();
	assert.equal((await post(env, act(), null)).status, 401);
	assert.equal((await post(env, act(), 'x'.repeat(64))).status, 401);
	assert.equal((await post(setup({ REMOTE_AUDIT_TOKEN_SHA256: '' }), act())).status, 503);
	let r = await post(env, act());
	assert.deepEqual(r.data, { ok: true, stored: 1, ends_on: '2026-12-18', keep_days: 30 });
	const [x] = rows(env);
	assert.equal(x.email, 'sam@example.ac.uk');
	assert.equal(x.verified, 1);
	r = await post(env, { actions: [act({ method: 'POST', verified: false }), act({ summary: 'x'.repeat(400) })] });
	assert.equal(r.data.stored, 2);
	assert.equal(rows(env)[2].summary.length, 300);
	assert.equal((await post(env, act({ hostname: 'other.amybo.org' }))).status, 400, 'only known Pis');
	assert.equal((await post(env, act({ method: 'GET' }))).status, 400);
	assert.equal((await post(env, act({ email: 'nope' }))).status, 400);
	assert.equal((await post(env, act({ at: '2020-01-01T00:00:00Z' }))).status, 400);
	assert.equal((await post(env, { actions: Array.from({ length: 51 }, () => act()) })).status, 413);
	assert.equal(rows(env).length, 3, 'a refused batch stores nothing');
	// A ping: no actions, just the course's last day for the Pi's own deletion.
	r = await post(env, { actions: [], hostname: 'remote.amybo.org' });
	assert.deepEqual(r.data, { ok: true, stored: 0, ends_on: '2026-12-18', keep_days: 30 });
	assert.equal((await post(env, { actions: [], hostname: 'nope.amybo.org' })).status, 400);
});

test('action records go 30 days after the last day; records for no known Pi after 180 days', async () => {
	const env = setup();
	await post(env, act({ at: '2026-12-02T10:00:00Z' }));
	env.DB.raw.prepare(`INSERT INTO remote_actions (hostname, email, at, method, path, summary, verified, received_at) VALUES ('gone.amybo.org', 'a@b.org', '2026-06-01T00:00:00Z', 'POST', '/x', 'x', 1, '2026-06-01T00:00:00Z')`).run();
	let r = await server.purge(env, new Date('2027-01-16T12:00:00Z'));
	assert.equal(rows(env).filter((x) => x.hostname === 'remote.amybo.org').length, 1, 'kept to the 30th day after the last day');
	assert.equal(r.actions, 1, 'the orphan, 180 days on');
	r = await server.purge(env, new Date('2027-01-17T12:00:00Z'));
	assert.equal(r.actions, 1);
	assert.equal(rows(env).length, 0);
});

test('the admin page: one row per person with sign-ins, name and last change; Cloudflare errors explained', async () => {
	const env = setup({ CF_ACCESS_API_TOKEN: 'cf-token', CF_ACCOUNT_ID: ACCOUNT });
	env.DB.raw.prepare(`INSERT INTO remote_applications (id, name, email, institution, reason, status, experiment_id, consent_at, created_at, updated_at) VALUES ('id1', 'Sam Student', 'sam@example.ac.uk', 'Glasgow', 'why', 'approved', 1, 'x', 'x', 'x')`).run();
	await post(env, act({ at: '2026-12-03T10:00:00Z' }));
	await post(env, act({ at: '2026-12-03T11:00:00Z', summary: 'started od_reading on mn01' }));
	const ok = (result) => new Response(JSON.stringify({ success: true, result }), { headers: { 'content-type': 'application/json' } });
	globalThis.fetch = async (url) => {
		const p = new URL(String(url)).pathname.replace(`/client/v4/accounts/${ACCOUNT}`, '');
		if (p === '/access/logs/access_requests') return ok([
			{ user_email: 'sam@example.ac.uk', ip_address: '198.51.100.7', country: 'gb', app_uid: APP, app_domain: 'remote.amybo.org', allowed: true, created_at: '2026-12-03T09:59:00Z' },
			{ user_email: 'hello@amybo.org', ip_address: '198.51.100.8', country: 'gb', app_uid: 'admin', app_domain: 'amybo.org/admin', allowed: true, created_at: '2026-12-03T09:00:00Z' },
		]);
		if (p === '/access/users') return ok([{ email: 'sam@example.ac.uk', name: '', last_successful_login: '2026-12-03T09:59:00Z' }]);
		return new Response('{}', { status: 404 });
	};
	let html = await (await activity.activityPage(env)).text();
	assert.match(html, /Sam Student/);
	assert.match(html, /198\.51\.100\.7 · GB/);
	assert.match(html, /started od_reading on mn01/);
	assert.match(html, /2 change\(s\) recorded/);
	assert.doesNotMatch(html, /198\.51\.100\.8/, 'sign-ins to other applications are not listed under the Pi');
	assert.match(html, /records deleted 2027-01-17/);
	globalThis.fetch = async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 });
	html = await (await activity.activityPage(env)).text();
	assert.match(html, /Access: Audit Logs Read/);
	assert.match(html, /started od_reading/, 'the Pi\'s records still show');
	html = await (await activity.activityPage(setup())).text();
	assert.match(html, /CF_ACCESS_API_TOKEN and CF_ACCOUNT_ID are not set/);
});

test('names for the Pi: public names keyed by the SHA-256 of the email, never an address; its own token only', async () => {
	const env = setup();
	const sha = (e) => createHash('sha256').update(e).digest('hex');
	const ins = env.DB.raw.prepare(`INSERT INTO remote_applications (id, name, public_name, name_key, email, institution, reason, status, experiment_id, consent_at, created_at, updated_at) VALUES (?,?,?,?,?,'','',?,?,'x','x','x')`);
	ins.run('a'.repeat(22), 'Ada L', 'Ada L', 'ada l', 'ada@example.ac.uk', 'approved', 1);
	ins.run('b'.repeat(22), 'Gone', 'Gone', 'gone', 'gone@example.org', 'rejected', null);
	const get = async (host, token = TOKEN) => {
		const res = await activity.getNames({ env, request: new Request(`https://amybo.org/api/remote/names?hostname=${host}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), data: {} });
		return { status: res.status, data: await res.json(), text: '' };
	};
	const r = await get('Remote.amybo.org');
	assert.equal(r.status, 200);
	assert.deepEqual(r.data.names, { [sha('hello@amybo.org')]: 'AMYBO admin', [sha('ada@example.ac.uk')]: 'Ada L' });
	assert.deepEqual([r.data.hostname, r.data.ends_on, r.data.keep_days], ['remote.amybo.org', '2026-12-18', 30]);
	assert.doesNotMatch(JSON.stringify(r.data), /@/, 'no address in the answer');
	assert.equal((await get('remote.amybo.org', '')).status, 401);
	assert.equal((await get('remote.amybo.org', 'x'.repeat(40))).status, 401);
	assert.equal((await get('other.amybo.org')).status, 400);
});

test('the admin activity page shows the public name with the email', async () => {
	const env = setup();
	env.DB.raw.prepare(`INSERT INTO remote_applications (id, name, public_name, name_key, email, institution, reason, status, experiment_id, consent_at, created_at, updated_at) VALUES (?,?,?,?,?,'','','approved',1,'x','x','x')`).run('a'.repeat(22), 'Ada L', 'Ada L', 'ada l', 'sam@example.ac.uk');
	await post(env, act());
	const html = await (await activity.activityPage(env)).text();
	assert.match(html, /<b>Ada L<\/b><\/td><td data-l="Email">sam@example\.ac\.uk/);
	assert.match(html, /kept until the experiment ends, then deleted within 30 days/);
});

// ---------- time spent ----------

const sha = (e) => createHash('sha256').update(e).digest('hex');
async function beat(env, body, token = TOKEN) {
	const res = await activity.postPresence({ env, request: new Request('https://amybo.org/api/remote/presence', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), data: {} });
	return { status: res.status, data: await res.json() };
}
const person = (env, id, name, email, consent = null, status = 'approved') => env.DB.raw.prepare(`INSERT INTO remote_applications (id, name, public_name, name_key, email, institution, reason, status, experiment_id, supervisor_consent_at, consent_at, created_at, updated_at) VALUES (?,?,?,?,?,'','',?,1,?,'x','x','x')`).run(id.repeat(22), name, name, name.toLowerCase(), email, status, consent);
const minutes = (user, from, n, changes = 0) => Array.from({ length: n }, (_, i) => ({ user, at: new Date(Date.parse(from) + i * 60000).toISOString(), changes: i === 0 ? changes : 0 }));

test('sessions: minutes less than 10 minutes apart are one session; its length counts both ends', () => {
	const rows = [...minutes('u', '2026-12-04T12:00:00Z', 5, 2), { at: '2026-12-04T12:14:00Z', changes: 1 }, { at: '2026-12-04T12:25:00Z', changes: 0 }].map((b) => ({ minute: b.at, changes: b.changes }));
	const s = activity.sessionsOf(rows);
	assert.deepEqual(s.map((x) => [x.start.slice(11, 16), x.end.slice(11, 16), x.minutes, x.changes]), [['12:00', '12:15', 15, 3], ['12:25', '12:26', 1, 0]]);
	assert.deepEqual(activity.sessionsOf([]), []);
	assert.equal(activity.duration(75), '1 h 15 min');
	assert.equal(activity.duration(9), '9 min');
});

test('the Pi sends minutes by hashed address, with its token only; a minute sent again keeps its highest count', async () => {
	const env = setup();
	const u = sha('ada@example.ac.uk');
	const day = new Date().toISOString().slice(0, 10);
	let r = await beat(env, { hostname: 'remote.amybo.org', beats: minutes(u, `${day}T10:00:00Z`, 3, 1) });
	assert.deepEqual([r.status, r.data.stored, r.data.ends_on, r.data.keep_days], [200, 3, '2026-12-18', 30]);
	await beat(env, { hostname: 'remote.amybo.org', beats: [{ user: u, at: `${day}T10:00:40Z`, changes: 4 }, { user: u, at: `${day}T10:01:00Z`, changes: 0 }] });
	const stored = env.DB.raw.prepare('SELECT * FROM remote_presence ORDER BY minute').all();
	assert.deepEqual(stored.map((x) => [x.minute.slice(11), x.changes]), [['10:00:00Z', 4], ['10:01:00Z', 0], ['10:02:00Z', 0]]);
	assert.ok(stored.every((x) => !JSON.stringify(x).includes('@')), 'no address is stored with the minutes');
	assert.equal((await beat(env, { hostname: 'remote.amybo.org', beats: [] }, '')).status, 401);
	assert.equal((await beat(env, { hostname: 'other.amybo.org', beats: [] })).status, 400);
	for (const bad of [{ user: 'ada@example.ac.uk', at: `${day}T10:00:00Z` }, { user: u, at: 'yesterday' }, { user: u, at: `${day}T10:00:00Z`, changes: -1 }]) assert.equal((await beat(env, { hostname: 'remote.amybo.org', beats: [bad] })).status, 400);
	assert.equal((await beat(env, { hostname: 'remote.amybo.org', beats: minutes(u, `${day}T00:00:00Z`, 501) })).status, 413);
});

test('time spent on the admin page and in the CSVs: per public name with the email; the supervisor export has only those who agreed, and no IP address', async () => {
	const env = setup({ CF_ACCESS_API_TOKEN: 'cf-token', CF_ACCOUNT_ID: ACCOUNT });
	person(env, 'a', 'Ada L', 'ada@example.ac.uk', '2026-12-04T11:55:00.000Z');
	person(env, 'b', 'Bo', 'bo@example.org');
	person(env, 'c', '-Cy', 'cy@example.org', '2026-12-04T11:56:00.000Z');
	env.DB.raw.prepare(`UPDATE remote_experiments SET ends_on = '2099-12-18' WHERE id = 1`).run();
	const day = new Date().toISOString().slice(0, 10);
	await beat(env, { hostname: 'remote.amybo.org', beats: [...minutes(sha('ada@example.ac.uk'), `${day}T10:00:00Z`, 20, 2), ...minutes(sha('ada@example.ac.uk'), `${day}T11:00:00Z`, 50), ...minutes(sha('bo@example.org'), `${day}T10:05:00Z`, 7), ...minutes(sha('gone@example.org'), `${day}T09:00:00Z`, 2)] });
	globalThis.fetch = async (url) => {
		const u = new URL(String(url));
		const ok = (result) => new Response(JSON.stringify({ success: true, result }), { headers: { 'content-type': 'application/json' } });
		if (u.pathname.endsWith('/access/logs/access_requests')) return ok([{ user_email: 'ada@example.ac.uk', created_at: `${day}T09:59:30Z`, ip_address: '198.51.100.7', country: 'gb', allowed: true, app_uid: APP, app_domain: 'remote.amybo.org' }, { user_email: 'bo@example.org', created_at: `${day}T10:04:00Z`, ip_address: '198.51.100.9', country: 'gb', allowed: true, app_uid: APP, app_domain: 'remote.amybo.org' }]);
		return ok([]);
	};
	const html = await (await activity.activityPage(env)).text();
	assert.match(html, /<h2>Time spent<\/h2>/);
	assert.match(html, /<b>Ada L<\/b><\/td><td data-l="Email">ada@example\.ac\.uk<\/td><td data-l="Total time"><b>1 h 10 min<\/b><br><small>2 session\(s\)/);
	assert.match(html, /10:00 to 10:20 UTC · 20 min · 2 change\(s\)/);
	assert.match(html, /<b>Bo<\/b>[\s\S]{0,200}<b>7 min<\/b>/);
	assert.match(html, /\(no longer signed up\)/);
	assert.match(html, /the 2 who agreed to share/);

	const csv = async (kind, experiment = 1) => { const res = await activity.activityCsv(env, kind, experiment); return { status: res.status, type: res.headers.get('content-type'), name: res.headers.get('content-disposition'), text: await res.text() }; };
	const all = await csv('time');
	assert.match(all.type, /^text\/csv/);
	assert.match(all.name, /attachment; filename="remote-time-remote\.amybo\.org-\d{4}-\d\d-\d\d\.csv"/);
	const lines = all.text.trim().split('\r\n');
	assert.equal(lines[0], 'public_name,email,record,start_utc,end_utc,minutes,changes,ip,country,shares_with_supervisor');
	assert.ok(lines.includes('Ada L,ada@example.ac.uk,total,,,70,2,,,yes'));
	assert.ok(lines.includes(`Ada L,ada@example.ac.uk,session,${day} 10:00,${day} 10:20,20,2,,,yes`));
	assert.ok(lines.includes(`Ada L,ada@example.ac.uk,sign_in,${day} 09:59,,,,198.51.100.7,GB,yes`));
	assert.ok(lines.includes('Bo,bo@example.org,total,,,7,0,,,no'));
	assert.ok(lines.some((l) => l.startsWith("'-Cy,cy@example.org,total")), 'a cell can never start a spreadsheet formula');
	assert.ok(lines.some((l) => l.startsWith('(no longer signed up),,total,,,2,0')));

	const sup = await csv('supervisor');
	assert.match(sup.name, /remote-for-supervisor-/);
	const sl = sup.text.trim().split('\r\n');
	assert.equal(sl[0], 'public_name,email,record,start_utc,end_utc,minutes,changes,agreed_to_share_utc');
	assert.ok(sl.includes('Ada L,ada@example.ac.uk,total,,,70,2,2026-12-04 11:55'));
	assert.ok(sl.includes(`Ada L,ada@example.ac.uk,sign_in,${day} 09:59,,,,2026-12-04 11:55`));
	assert.doesNotMatch(sup.text, /bo@example\.org|Bo,|198\.51\.100|no longer signed up|hello@amybo\.org/, 'only the people who agreed; no IP addresses');
	assert.equal((await csv('other')).status, 404);
	assert.equal((await csv('time', 99)).status, 404);

	// Retention: with the action records, on the 30th day after the last day.
	env.DB.raw.prepare(`UPDATE remote_experiments SET ends_on = '2026-12-18' WHERE id = 1`).run();
	await server.purge(env, new Date('2027-01-16T12:00:00Z'));
	assert.ok(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM remote_presence').get().n > 0);
	await server.purge(env, new Date('2027-01-17T12:00:00Z'));
	assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM remote_presence').get().n, 0);
});
