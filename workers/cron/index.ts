// The amybo.org cron Worker: Events&I's scheduled jobs, plus deleting lecture-poll answers after their retention date,
// and deleting remote-access applications (and taking people off the Pis' Access policies) when their course has ended,
// and the Zotero sync of closed-access papers into the AMYBO group (src/zotero/sync.ts): every 5 minutes for a person
// whose library changed in the last hour, hourly for everyone else, every 6 hours after a quiet week (adaptive polling;
// ZOTERO_ACTIVE_MINUTES, ZOTERO_IDLE_MINUTES, ZOTERO_ACTIVE_WINDOW_MINUTES, ZOTERO_DORMANT_MINUTES,
// ZOTERO_DORMANT_AFTER_DAYS). Optionally pushed by the ZoteroStream Durable Object
// (workers/cron/stream.ts, src/zotero/stream.ts) when ZOTERO_PUSH = "true"; off by default, and then the object is never
// started. Nothing at all until ZOTERO_GROUP_KEY and ZOTERO_KEY_SECRET are set.
import events from '../../eventsandeye/worker/index';
import { purge } from '../../src/glasgow/db';
import { purge as purgeRemote, type Env as RemoteEnv } from '../../src/remote/server';
import { runZoteroSync, type ZoteroEnv } from '../../src/zotero/sync';
import { ensureStream, type StreamEnv } from './ensure';

export { ZoteroStream } from './stream';

type Env = RemoteEnv & ZoteroEnv & StreamEnv;

export default {
	...events,
	async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
		await events.scheduled(event, env, ctx);
		ctx.waitUntil(purge(env).then((r) => console.log('glasgow purge', JSON.stringify(r))).catch((e) => console.error('glasgow purge failed', e)));
		// Hourly is plenty (the cron runs every 5 minutes), and keeps a failing Access sync from calling Cloudflare all day.
		if (new Date(event.scheduledTime).getUTCMinutes() < 5) ctx.waitUntil(purgeRemote(env).then((r) => console.log('remote purge', JSON.stringify(r))).catch((e) => console.error('remote purge failed', e)));
		ctx.waitUntil(ensureStream(env).catch((e) => console.error('zotero stream failed', e)));
		ctx.waitUntil(runZoteroSync(env).then((r) => r.ran && console.log('zotero sync', JSON.stringify({ requests: r.requests, d1: r.d1, discovered: r.discovered, people: r.people.map((p) => ({ user: p.userId, status: p.status, created: p.created.length, updated: p.updated.length, unchanged: p.unchanged.length, skipped: p.skipped.length, removed: p.removed.length, unmatched: p.unmatched, left: p.left, failed: p.failed?.length ?? 0, errors: p.errors.length })) }))).catch((e) => console.error('zotero sync failed', e)));
	},
} satisfies ExportedHandler<Env>;
