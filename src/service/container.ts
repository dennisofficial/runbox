import { createAgent37Client } from '../agent37/client';
import { type PoolCounts, parsePool, poolCounts } from '../core/pool';
import { ownedVms } from '../core/scope';
import type { Env } from '../env';
import { createGithubApp, type GithubPort } from '../github/app';
import { BOOTSTRAP_SCRIPT } from '../runner/bootstrap';
import { RUNNER_IMAGE } from '../runner/image';
import { ensureTemplate } from './ensure-template';
import {
  type ControllerDeps,
  type ControllerSettings,
  handleQueued,
  RUNBOX_VM_PREFIX,
} from './on-workflow-job';
import { isPoolVm, toPoolVm } from './pool';
import { createReconcile, type ReconcileDeps } from './reconcile';

/** Builds the real adapters from env. Single tenant: one GitHub App, one Agent37 key. */

export function createController(env: Env): {
  deps: ControllerDeps;
  github: GithubPort;
  reconcile: ReturnType<typeof createReconcile>;
  poolStatus(): Promise<PoolCounts>;
} {
  const github = createGithubApp({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET,
  });
  const agent37 = createAgent37Client({
    apiKey: env.AGENT37_API_KEY,
    template: env.RUNBOX_TEMPLATE,
  });
  const settings: ControllerSettings = {
    maxVms: env.RUNBOX_MAX_VMS,
    allowPublicRepos: env.RUNBOX_ALLOW_PUBLIC_REPOS,
    appId: env.GITHUB_APP_ID,
    pool: parsePool(env.RUNBOX_POOL),
    image: RUNNER_IMAGE,
    perfShare: env.RUNBOX_PERF_SHARE,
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
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  const reconcileDeps: ReconcileDeps = {
    github,
    agent37,
    settings,
    startQueued: (installationId, job) =>
      handleQueued(deps, {
        installationId,
        job: { id: job.id, labels: job.labels },
        repo: job.repo,
        repoIsPublic: job.repoIsPublic,
        runId: job.runId,
      }),
  };

  return {
    deps,
    github,
    reconcile: createReconcile(reconcileDeps),
    async poolStatus() {
      const vms = ownedVms(await agent37.listVms({ prefix: RUNBOX_VM_PREFIX }), settings.appId);
      return poolCounts(vms.filter(isPoolVm).map(toPoolVm));
    },
  };
}
