// Live lecture polling: POST a picture for a tap question (the bytes as the body), with X-Presenter-Token.
import { preflight } from '../../../../src/glasgow/core';
import { postImage, type GlasgowEnv } from '../../../../src/glasgow/db';

export const onRequestPost = ({ env, request }: EventContext<GlasgowEnv, string, unknown>) => postImage(env, request);
export const onRequestOptions = preflight;
