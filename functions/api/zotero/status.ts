import { handle, postStatus } from '../../../src/zotero/server';

export const onRequestPost = handle(postStatus);
