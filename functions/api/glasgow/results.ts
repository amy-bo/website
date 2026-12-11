// Live lecture polling: GET ?q=<id> totals for one question (counts and values only; never devices). &compare=1 for a re-ask; the
// correct answers and scores only with X-Presenter-Token.
import { preflight } from '../../../src/glasgow/core';
import { getResults, type GlasgowEnv } from '../../../src/glasgow/db';

export const onRequestGet = ({ env, request }: EventContext<GlasgowEnv, string, unknown>) => {
	const p = new URL(request.url).searchParams;
	return getResults(env, p.get('set'), p.get('q'), request);
};
export const onRequestOptions = preflight;
