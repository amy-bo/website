// A READ-ONLY dry run of the Zotero sync (src/zotero/sync.ts) against real libraries: what it WOULD create, update and
// skip, with no write to Zotero at all. Every request that is not a GET is refused before it leaves this process and is
// recorded instead, with a made-up success answer so the run carries on as if it had been written.
//
//   node scripts/zotero-dry-run.mjs --hdr <file> [--group 6719845] [--out <dir>] [--record]
//
// --hdr: a file holding one line "Zotero-API-Key: <key>" (mode 600). The key is used for both sides here (the person's
//        library and the group), for reading only, and is never printed. --record also saves every answer (for fixtures).
// Needs Node 22.18+ (it runs the TypeScript sources directly) and nothing from npm.
import { register } from 'node:module';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { d1 } from '../tests/helpers/d1.mjs';

register('../tests/helpers/ts-resolve.mjs', import.meta.url);
const { runZoteroSync } = await import('../src/zotero/sync.ts');
const core = await import('../src/zotero/core.ts');

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const hdr = arg('hdr');
if (!hdr) { console.error('usage: node scripts/zotero-dry-run.mjs --hdr <file> [--group 6719845] [--out <dir>] [--record]'); process.exit(2); }
const KEY = /^Zotero-API-Key:\s*(\S+)/im.exec(readFileSync(hdr, 'utf8'))?.[1];
if (!KEY) { console.error('no Zotero-API-Key line in', hdr); process.exit(2); }
const GROUP = arg('group', '6719845');
const OUT = arg('out', 'zotero-dry-run');
const RECORD = process.argv.includes('--record');
mkdirSync(`${OUT}/recorded`, { recursive: true });

const writes = [];
const gets = [];
let fakeVersion = 0;
let fakeKey = 0;
const scrub = (s) => s.split(KEY).join('<key>');
async function guardedFetch(url, init = {}) {
	const method = (init.method ?? 'GET').toUpperCase();
	const path = String(url).replace('https://api.zotero.org', '');
	if (method !== 'GET') {
		const body = init.body ? JSON.parse(init.body) : null;
		const v = (fakeVersion = Math.max(fakeVersion, Number(init.headers?.['If-Unmodified-Since-Version'] ?? 0)) + 1);
		writes.push({ method, path, ifUnmodifiedSinceVersion: init.headers?.['If-Unmodified-Since-Version'] ?? null, body });
		if (method === 'POST') {
			const successful = Object.fromEntries((body ?? []).map((o, i) => { const key = `DRY${String(++fakeKey).padStart(5, '0')}`; return [String(i), { key, version: v, data: { ...o, key, version: v } }]; }));
			return new Response(JSON.stringify({ successful, success: Object.fromEntries(Object.entries(successful).map(([i, o]) => [i, o.key])), unchanged: {}, failed: {} }), { status: 200, headers: { 'content-type': 'application/json', 'last-modified-version': String(v) } });
		}
		return new Response(null, { status: 204, headers: { 'last-modified-version': String(v) } });
	}
	const res = await fetch(url, { ...init, method: 'GET' });
	const text = res.status === 304 ? '' : await res.text();
	const lmv = Number(res.headers.get('last-modified-version'));
	if (lmv > fakeVersion && path.startsWith(`/groups/${GROUP}/`)) fakeVersion = lmv;
	gets.push({ path, status: res.status });
	if (RECORD) {
		const keep = Object.fromEntries([...res.headers].filter(([k]) => ['last-modified-version', 'total-results', 'content-type', 'backoff', 'retry-after'].includes(k)));
		writeFileSync(`${OUT}/recorded/${String(gets.length).padStart(4, '0')}.json`, scrub(JSON.stringify({ path, status: res.status, headers: keep, body: text })));
	}
	return new Response(res.status === 304 ? null : text, { status: res.status, headers: res.headers });
}

const DB = d1();
const MIG = new URL('../eventsandeye/migrations/', import.meta.url);
for (const f of readdirSync(MIG).filter((f) => f.endsWith('.sql')).sort()) DB.raw.exec(readFileSync(new URL(f, MIG), 'utf8'));
const SECRET = ['dry', 'run', 'only'].join('-').repeat(4);
const env = { DB, DEV_MODE: 'true', TOKEN_SECRET: ['dry', 'run', 'links'].join('-').repeat(4), ZOTERO_GROUP_ID: GROUP, ZOTERO_GROUP_KEY: KEY, ZOTERO_KEY_SECRET: SECRET, SITE_URL: 'https://amybo.org' };

const info = JSON.parse(await (await guardedFetch('https://api.zotero.org/keys/current', { headers: { 'Zotero-API-Version': '3', 'Zotero-API-Key': KEY } })).text());
const access = core.checkAccess(info);
const now = new Date().toISOString();
DB.raw.prepare("INSERT INTO zotero_people (user_id, username, display_name, key_enc, key_hash, status, next_due, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', 0, ?, ?)")
	.run(info.userID, info.username ?? null, info.displayName ?? null, await core.encryptKey(SECRET, KEY), await core.keyHash(KEY), now, now);

const first = await runZoteroSync(env, { fetch: guardedFetch, all: true, budget: 2000 });
const firstWrites = writes.length;
const firstGets = gets.length;
// The next hourly run, straight after: should cost one request per side and write nothing.
DB.raw.exec('UPDATE zotero_people SET next_due = 0');
const second = await runZoteroSync(env, { fetch: guardedFetch, all: true, budget: 2000 });

const p = first.people[0] ?? {};
const summary = {
	at: now, group: GROUP, user: { id: info.userID, name: info.displayName || info.username },
	keyCheck: { wouldBeAccepted: access.ok, problems: access.problems, extras: access.extras },
	firstRun: {
		requests: first.requests, gets: firstGets, writesThatWouldBeSent: firstWrites,
		create: p.created?.length ?? 0, update: p.updated?.length ?? 0, unchanged: p.unchanged?.length ?? 0, skip: p.skipped?.length ?? 0, removed: p.removed?.length ?? 0,
		notesCreate: p.notesCreated ?? 0, notesUpdate: p.notesUpdated ?? 0, highlightNotes: p.highlightNotes ?? 0, left: p.left ?? 0, errors: p.errors ?? [], status: p.status,
	},
	secondRun: { requests: second.requests, writes: writes.length - firstWrites, why: second.why ?? null, people: second.people.map((x) => ({ created: x.created.length, updated: x.updated.length, unchanged: x.unchanged.length })) },
	items: { created: p.created, updated: p.updated, unchanged: p.unchanged, skipped: p.skipped, removed: p.removed },
	writes: writes.map((w) => ({ method: w.method, path: w.path, ifUnmodifiedSinceVersion: w.ifUnmodifiedSinceVersion, objects: Array.isArray(w.body) ? w.body.map((o) => ({ itemType: o.itemType, title: o.title ?? undefined, parentItem: o.parentItem ?? undefined, tags: o.tags?.map((t) => t.tag), relations: o.relations })) : { itemType: w.body?.itemType, title: w.body?.title, tags: w.body?.tags?.map((t) => t.tag) } })),
	attachmentsSent: writes.filter((w) => JSON.stringify(w.body).includes('"itemType":"attachment"')).length,
};
writeFileSync(`${OUT}/report.json`, scrub(JSON.stringify(summary, null, 1)));
console.log(scrub(JSON.stringify({ user: summary.user.name, keyCheck: summary.keyCheck.wouldBeAccepted ? 'accepted' : `refused: ${access.problems.length} problem(s)`, firstRun: { ...summary.firstRun, errors: summary.firstRun.errors.length }, secondRun: summary.secondRun, attachmentsSent: summary.attachmentsSent }, null, 1)));
