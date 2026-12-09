// The amybo.org cron Worker: Events&I's scheduled jobs, plus deleting lecture-poll answers after their retention date,
// and deleting remote-access applications (and taking people off the Pis' Access policies) when their course has ended,
// and the Zotero sync of closed-access papers into the AMYBO group: pushed by the ZoteroStream Durable Object
// (workers/cron/stream.ts, src/zotero/stream.ts) when Zotero says a library changed, plus a full check of each person
// once a day here (src/zotero/sync.ts; sooner while a big first sync is still under way). Nothing at all until
// ZOTERO_GROUP_KEY and ZOTERO_KEY_SECRET are set.
import events from '../../eventsandeye/worker/index';
import { purge } from '../../src/glasgow/db';
import { purge as purgeRemote, type Env as RemoteEnv } from '../../src/remote/server';
import { runZoteroSync, type ZoteroEnv } from '../../src/zotero/sync';

export { ZoteroStream } from './stream';

type Env = RemoteEnv & ZoteroEnv & { ZOTERO_STREAM?: DurableObjectNamespace };

/** Start the stream object if it is not running (it then keeps itself going with its alarm). */
async function ensureStream(env: Env) {
	if (!env.ZOTERO_STREAM || !env.ZOTERO_GROUP_KEY || !env.ZOTERO_KEY_SECRET || env.ZOTERO_PUSH === 'false') return;
	const res = await env.ZOTERO_STREAM.get(env.ZOTERO_STREAM.idFromName('zotero')).fetch('https://zotero-stream/ensure', { method: 'POST' });
	const s = (await res.json()) as { connected: boolean; subscribed: number[] };
	if (!s.connected) console.log('zotero stream', JSON.stringify({ connected: s.connected, subscribed: s.subscribed.length }));
}

export default {
	...events,
	async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
		await events.scheduled(event, env, ctx);
		ctx.waitUntil(purge(env).then((r) => console.log('glasgow purge', JSON.stringify(r))).catch((e) => console.error('glasgow purge failed', e)));
		// Hourly is plenty (the cron runs every 5 minutes), and keeps a failing Access sync from calling Cloudflare all day.
		if (new Date(event.scheduledTime).getUTCMinutes() < 5) ctx.waitUntil(purgeRemote(env).then((r) => console.log('remote purge', JSON.stringify(r))).catch((e) => console.error('remote purge failed', e)));
		ctx.waitUntil(ensureStream(env).catch((e) => console.error('zotero stream failed', e)));
		ctx.waitUntil(runZoteroSync(env).then((r) => r.ran && console.log('zotero sync', JSON.stringify({ requests: r.requests, people: r.people.map((p) => ({ user: p.userId, status: p.status, created: p.created.length, updated: p.updated.length, unchanged: p.unchanged.length, skipped: p.skipped.length, removed: p.removed.length, left: p.left, errors: p.errors.length })) }))).catch((e) => console.error('zotero sync failed', e)));
	},
} satisfies ExportedHandler<Env>;
