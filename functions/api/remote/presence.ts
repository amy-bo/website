// From the Pis' audit proxies: minutes in which each signed-in person was connected (src/remote/activity.ts). Bearer token.
import { postPresence } from '../../../src/remote/activity';

export const onRequestPost = postPresence;
