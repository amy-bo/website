// Who signed in to each Pi and what they changed (admins only: behind ../../_middleware.ts, the admin Access check).
import { activityPage, type Env } from '../../../../src/remote/activity';

export const onRequestGet: PagesFunction<Env> = async ({ env }) => activityPage(env);
