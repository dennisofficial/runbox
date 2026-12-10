import { loadEnv } from '@/env';
import { createController } from '@/service/container';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Operator check: which account owns the App and where it is installed. Uses CRON_SECRET. */
export async function GET(request: Request): Promise<Response> {
  const env = loadEnv();
  if (request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const controller = createController(env);
  const [app, pool] = await Promise.all([controller.github.describeApp(), controller.poolStatus()]);
  return Response.json({ ...app, pool });
}
