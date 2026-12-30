import { createAgent37Client } from '../agent37/client';
import type { Env } from '../env';
import { createGithubApp, type GithubPort } from '../github/app';
import { BOOTSTRAP_SCRIPT } from '../runner/bootstrap';
import { RUNNER_IMAGE } from '../runner/image';
import { activity } from './activity';
import { type AdoptSummary, fillFreedSlot } from './adopt';
import { coalesce } from './coalesce';
import { ensureTemplate } from './ensure-template';
import {
  type ControllerDeps,
  type ControllerSettings,
  handleCompleted,
  handleInProgress,
  handleQueued,
} from './on-workflow-job';
import { createReconcile, fullScanState, type ReconcileDeps } from './reconcile';
import type { WebhookHandlers } from './webhook';

/** Builds the real adapters from env. Single tenant: one GitHub App, one Agent37 key. */

// Module scope, so a burst of completions on one warm instance shares one refill per installation.
const refillOnce = coalesce<number, AdoptSummary>();

export function createController(env: Env): {
  deps: ControllerDeps;
  github: GithubPort;
  reconcile: ReturnType<typeof createReconcile>;
  webhook: Omit<WebhookHandlers, 'runAfterResponse'>;
} {
  const github = createGithubApp({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET,
  });
  const agent37 = createAgent37Client({
    apiKey: env.AGENT37_API_KEY,
    template: env.RUNBOX_TEMPLATE,
    registryAuth: env.registryAuth,
  });
  const settings: ControllerSettings = {
    maxVms: env.RUNBOX_MAX_VMS,
    repoLimits: env.repoLimits,
    allowPublicRepos: env.RUNBOX_ALLOW_PUBLIC_REPOS,
    appId: env.GITHUB_APP_ID,
    perf: env.perfSetting,
  };

  const deps: ControllerDeps = {
    github,
    agent37,
    settings,
    bootstrapScript: BOOTSTRAP_SCRIPT,
    ensureTemplate: async () => {
      await ensureTemplate(agent37, env.RUNBOX_TEMPLATE, RUNNER_IMAGE);
    },
    now: () => Date.now(),
  };

  const reconcileDeps: ReconcileDeps = {
    github,
    agent37,
    settings,
    activity,
    fullScan: fullScanState,
    startQueued: (installationId, job) =>
      handleQueued(
        deps,
        {
          installationId,
          job: { id: job.id, labels: job.labels },
          repo: job.repo,
          repoIsPublic: job.repoIsPublic,
          runId: job.runId,
          headRepoFullName: job.headRepoFullName,
        },
        { vmName: job.vmName },
      ),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  return {
    deps,
    github,
    reconcile: createReconcile(reconcileDeps),
    webhook: {
      verify: github.verifyWebhook,
      queued: (event) => {
        activity.note(event.installationId, event.repo, Date.now());
        return handleQueued(deps, event);
      },
      inProgress: (event) => {
        activity.note(event.installationId, event.repo, Date.now());
        return handleInProgress(deps, event);
      },
      completed: async ({ installationId, repo, ...event }) => {
        if (repo !== undefined) activity.note(installationId, repo, Date.now());
        const result = await handleCompleted(deps, { installationId, repo, ...event });
        if (result.kind !== 'deleted' || !result.atLimit) return result;
        const refill = await refillOnce(installationId, () =>
          fillFreedSlot(reconcileDeps, { installationId, now: Date.now() }),
        );
        return { ...result, refill };
      },
    },
  };
}
