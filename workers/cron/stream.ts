// The ZoteroStream Durable Object: one instance ("zotero") holds the WebSocket to wss://stream.zotero.org and runs a
// person's sync when Zotero says their library changed. All the logic is in src/zotero/stream.ts; this is the runtime
// glue: the outbound WebSocket, the object's storage and its alarm. Started (and kept started) by the cron Worker.
import { DurableObject } from 'cloudflare:workers';
import { STREAM_URL, StreamCore } from '../../src/zotero/stream';
import type { ZoteroEnv } from '../../src/zotero/sync';

export class ZoteroStream extends DurableObject<ZoteroEnv> {
	private core: StreamCore;
	constructor(ctx: DurableObjectState, env: ZoteroEnv) {
		super(ctx, env);
		this.core = new StreamCore({
			env,
			store: {
				get: (k) => ctx.storage.get(k),
				put: (k, v) => ctx.storage.put(k, v),
				setAlarm: (at) => ctx.storage.setAlarm(at),
			},
			connect: async () => {
				const res = await fetch(STREAM_URL, { headers: { Upgrade: 'websocket' } });
				const ws = res.webSocket;
				if (!ws) throw new Error(`stream.zotero.org answered ${res.status}, not a WebSocket`);
				return ws as unknown as import('../../src/zotero/stream').StreamSocket;
			},
		});
	}

	/** POST /ensure (the cron, every 5 minutes): connect and subscribe if not already; answers the status. */
	async fetch(): Promise<Response> {
		await this.core.ensure();
		return Response.json(await this.core.status());
	}

	async alarm() {
		await this.core.alarm();
	}
}
