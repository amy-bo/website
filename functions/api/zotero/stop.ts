import { handle, postStop } from '../../../src/zotero/server';

export const onRequestPost = handle(postStop);
