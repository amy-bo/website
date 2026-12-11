// Live lecture polling: GET a tap question's picture (public, cached); DELETE it with X-Presenter-Token.
import { preflight } from '../../../../src/glasgow/core';
import { deleteImage, getImage, type GlasgowEnv } from '../../../../src/glasgow/db';

type Ctx = EventContext<GlasgowEnv, 'name', unknown>;
const nameOf = (ctx: Ctx) => String(ctx.params.name ?? '');
export const onRequestGet = (ctx: Ctx) => getImage(ctx.env, nameOf(ctx));
export const onRequestDelete = (ctx: Ctx) => deleteImage(ctx.env, ctx.request, nameOf(ctx));
export const onRequestOptions = preflight;
