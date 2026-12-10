import { loadEnv } from '@/env';
import { createController } from '@/service/container';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const env = loadEnv();
  if (request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const controller = createController(env);
  const summary = await controller.reconcile(Date.now());
  for (const error of summary.errors) {
    console.error(`runbox: reconcile error ${error}`);
  }
  return Response.json(summary);
}
