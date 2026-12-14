import { z } from 'zod';
import type { WebhookVerifier } from '../github/app';
import type { CompletedEvent, InProgressEvent, QueuedEvent } from './on-workflow-job';

/**
 * The `workflow_job` webhook. It verifies and parses the delivery, then answers at once and
 * does the work after the response: GitHub drops a delivery that takes longer than 10 seconds.
 */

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

export type WebhookHandlers = {
  verify: WebhookVerifier;
  queued(event: QueuedEvent): Promise<unknown>;
  inProgress(event: InProgressEvent): Promise<unknown>;
  completed(event: CompletedEvent & { installationId: number }): Promise<unknown>;
  /** Runs work after the response is sent: Next.js `after()`, which Vercel keeps alive. */
  runAfterResponse(task: () => Promise<void>): void;
};

export type WebhookResponse = { status: number; body: Record<string, unknown> };

export async function receiveWebhook(
  handlers: WebhookHandlers,
  request: { headers: Record<string, string | undefined>; rawBody: string },
): Promise<WebhookResponse> {
  const event = await handlers.verify(request);
  if (event === null) return { status: 401, body: { error: 'invalid signature' } };
  if (event.name !== 'workflow_job') return { status: 200, body: { ignored: event.name } };

  const parsed = payloadSchema.safeParse(event.payload);
  if (!parsed.success) return { status: 400, body: { error: 'invalid payload' } };
  const payload = parsed.data;
  if (payload.installation === null || payload.installation === undefined) {
    return { status: 200, body: { ignored: 'no-installation' } };
  }
  const installationId = payload.installation.id;
  const repo = `${payload.repository.owner.login}/${payload.repository.name}`;
  const job = payload.workflow_job;
  const repoIsPublic = !payload.repository.private;

  const work = workFor(handlers, payload.action, {
    installationId,
    repo,
    repoIsPublic,
    job,
  });
  if (work === null) return { status: 200, body: { ignored: payload.action } };

  handlers.runAfterResponse(async () => {
    try {
      const result = await work();
      console.log(`runbox: ${payload.action} job=${job.id} ${JSON.stringify(result)}`);
    } catch (error) {
      console.error(`runbox: ${payload.action} job=${job.id} failed: ${(error as Error).message}`);
    }
  });
  return { status: 202, body: { accepted: payload.action, job: job.id } };
}

function workFor(
  handlers: WebhookHandlers,
  action: string,
  input: {
    installationId: number;
    repo: string;
    repoIsPublic: boolean;
    job: z.infer<typeof payloadSchema>['workflow_job'];
  },
): (() => Promise<unknown>) | null {
  const { installationId, repo, repoIsPublic, job } = input;
  if (action === 'queued') {
    return () =>
      handlers.queued({
        installationId,
        job: { id: job.id, labels: job.labels },
        repo,
        repoIsPublic,
        runId: job.run_id,
        headRepoFullName: job.head_repository?.full_name ?? null,
      });
  }
  if (action === 'in_progress') {
    return () =>
      handlers.inProgress({
        installationId,
        jobId: job.id,
        runnerName: job.runner_name ?? null,
        repo,
        repoIsPublic,
      });
  }
  if (action === 'completed') {
    return () =>
      handlers.completed({
        installationId,
        repo,
        runnerName: job.runner_name ?? null,
        job: { startedAt: job.started_at ?? null, completedAt: job.completed_at ?? null },
      });
  }
  return null;
}
