// Live lecture polling: POST {lecture} with X-Presenter-Token: the lecture the phones' header names (the deck sets it on load).
import { preflight } from '../../../src/glasgow/core';
import { postLecture, type GlasgowEnv } from '../../../src/glasgow/db';

export const onRequestPost = ({ env, request }: EventContext<GlasgowEnv, string, unknown>) => postLecture(env, request);
export const onRequestOptions = preflight;
