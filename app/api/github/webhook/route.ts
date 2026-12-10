import { z } from 'zod';
import { loadEnv } from '@/env';
import { createController } from '@/service/container';
import { handleCompleted, handleInProgress, handleQueued } from '@/service/on-workflow-job';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const payloadSchema = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }).nullish(),
  repository: z.object({
    name: z.string(),
    private: z.boolean(),
    owner: z.object({ login: z.string() }),
  }),
  workflow_job: z.object({
    id: z.number(),
    run_id: z.number(),
    labels: z.array(z.string()),
    status: z.string(),
    runner_name: z.string().nullish(),
    started_at: z.string().nullable().optional(),
    completed_at: z.string().nullable().optional(),
    head_repository: z.object({ full_name: z.string() }).nullish(),
  }),
});

export async function POST(request: Request): Promise<Response> {
  const env = loadEnv();
  const controller = createController(env);
  const rawBody = await request.text();

  const headers: Record<string, string | undefined> = {
    'x-hub-signature-256': request.headers.get('x-hub-signature-256') ?? undefined,
    'x-github-event': request.headers.get('x-github-event') ?? undefined,
  };
  const event = await controller.github.verifyWebhook({ headers, rawBody });
  if (event === null) {
    return Response.json({ error: 'invalid signature' }, { status: 401 });
  }
  if (event.name !== 'workflow_job') {
    return Response.json({ ignored: event.name });
  }

  const parsed = payloadSchema.safeParse(event.payload);
  if (!parsed.success) {
    return Response.json({ error: 'invalid payload' }, { status: 400 });
  }
  const payload = parsed.data;
  if (payload.installation === null || payload.installation === undefined) {
    return Response.json({ ignored: 'no-installation' });
  }
  const installationId = payload.installation.id;
  const repo = `${payload.repository.owner.login}/${payload.repository.name}`;

  if (payload.action === 'queued') {
    const result = await handleQueued(controller.deps, {
      installationId,
      job: { id: payload.workflow_job.id, labels: payload.workflow_job.labels },
      repo,
      repoIsPublic: !payload.repository.private,
      runId: payload.workflow_job.run_id,
      headRepoFullName: payload.workflow_job.head_repository?.full_name ?? null,
    });
    return Response.json(result);
  }

  if (payload.action === 'in_progress') {
    const result = await handleInProgress(controller.deps, {
      installationId,
      jobId: payload.workflow_job.id,
      runnerName: payload.workflow_job.runner_name ?? null,
      repo,
      repoIsPublic: !payload.repository.private,
    });
    return Response.json(result);
  }

  if (payload.action === 'completed') {
    const result = await handleCompleted(controller.deps, {
      runnerName: payload.workflow_job.runner_name ?? null,
      job: {
        startedAt: payload.workflow_job.started_at ?? null,
        completedAt: payload.workflow_job.completed_at ?? null,
      },
    });
    return Response.json(result);
  }

  return Response.json({ ignored: payload.action });
}
