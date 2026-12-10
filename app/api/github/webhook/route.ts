import { after } from 'next/server';
import { loadEnv } from '@/env';
import { createController } from '@/service/container';
import { receiveWebhook } from '@/service/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// The response goes out at once; this bounds the work after it (VM create and bootstrap).
export const maxDuration = 300;

export async function POST(request: Request): Promise<Response> {
  const controller = createController(loadEnv());
  const response = await receiveWebhook(
    { ...controller.webhook, runAfterResponse: after },
    {
      headers: {
        'x-hub-signature-256': request.headers.get('x-hub-signature-256') ?? undefined,
        'x-github-event': request.headers.get('x-github-event') ?? undefined,
      },
      rawBody: await request.text(),
    },
  );
  return Response.json(response.body, { status: response.status });
}
