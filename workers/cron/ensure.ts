// Starting the ZoteroStream Durable Object from the cron, kept apart from index.ts so the tests can check that it is never
// started while push is off (the default since 10 Dec 2026).
import type { ZoteroEnv } from '../../src/zotero/sync';

export type StreamEnv = ZoteroEnv & { ZOTERO_STREAM?: DurableObjectNamespace };

/**
 * Start the stream object if it is not running (it then keeps itself going with its alarm). Only with ZOTERO_PUSH =
 * "true": otherwise the object is never addressed, so it is never created and costs nothing.
 */
export async function ensureStream(env: StreamEnv) {
	if (env.ZOTERO_PUSH !== 'true' || !env.ZOTERO_STREAM || !env.ZOTERO_GROUP_KEY || !env.ZOTERO_KEY_SECRET) return;
	const res = await env.ZOTERO_STREAM.get(env.ZOTERO_STREAM.idFromName('zotero')).fetch('https://zotero-stream/ensure', { method: 'POST' });
	const s = (await res.json()) as { connected: boolean; subscribed: number[] };
	if (!s.connected) console.log('zotero stream', JSON.stringify({ connected: s.connected, subscribed: s.subscribed.length }));
}
