import { handle, postStart } from '../../../src/zotero/server';

export const onRequestPost = handle(postStart);
