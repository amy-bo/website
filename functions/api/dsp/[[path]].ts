// DSP story pages: saved views, notes and stories, the vote and the forum thread (src/dsp/server.ts). Signed-in only.
import { dspApi, type DspEnv } from '../../../src/dsp/server';

export const onRequest: PagesFunction<DspEnv> = (ctx) => dspApi(ctx as never);
