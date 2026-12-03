// For the Pis' audit proxies: public user names by hashed email address (src/remote/activity.ts). Bearer token.
import { getNames } from '../../../src/remote/activity';

export const onRequestGet = getNames;
