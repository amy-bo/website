// amybo.org/remote (and amy.bo/remote, which redirects here): a browser that chose to be remembered goes straight to its
// experiment's sign-in; everyone else gets the static page (src/content/docs/remote/index.mdx). A middleware, not a
// route, because the link pages' catch-all (functions/[page]/) would otherwise take the request first. Only /remote and
// /remote/ reach Functions at all (public/_routes.json).
import { type Env, remoteGate } from '../../src/remote/server';

export const onRequest: PagesFunction<Env> = (ctx) => {
	const path = new URL(ctx.request.url).pathname;
	if (ctx.request.method !== 'GET' || (path !== '/remote' && path !== '/remote/')) return ctx.next();
	return remoteGate(ctx);
};
