// Who signed in to each Pi and what they changed (admins only: behind ../../_middleware.ts, the admin Access check).
import { activityCsv, activityPage, type Env } from '../../../../src/remote/activity';

export const onRequestGet: PagesFunction<Env> = async ({ env, request }) => {
	const q = new URL(request.url).searchParams;
	// ?csv=time (everyone, for the organiser) or ?csv=supervisor (only the people who agreed to share), for one experiment.
	return q.has('csv') ? activityCsv(env, q.get('csv') ?? '', Number(q.get('experiment'))) : activityPage(env);
};
