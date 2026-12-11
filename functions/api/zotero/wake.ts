import { handle, postWake } from '../../../src/zotero/server';

export const onRequestPost = handle(postWake);
