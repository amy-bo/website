import { handle, postCheck } from '../../../src/zotero/server';

export const onRequestPost = handle(postCheck);
