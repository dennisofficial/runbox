import { type Agent37Port, createAgent37Client } from '../agent37/client';
import { decrypt, parseEncryptionKey } from '../core/crypto';
import { createDbStore } from '../db/store';
import type { Env } from '../env';
import { createGithubApp, type GithubPort } from '../github/app';
import { BOOTSTRAP_SCRIPT } from '../runner/bootstrap';
import { type ControllerDeps, handleQueued, type InstallationRecord } from './on-workflow-job';
import { createReconcile, type ReconcileDeps } from './reconcile';

/** Builds the real adapters from env. Routes call this once per request. */

export function createController(env: Env): {
  deps: ControllerDeps;
  github: GithubPort;
  reconcile: ReturnType<typeof createReconcile>;
} {
  const key = parseEncryptionKey(env.RUNBOX_ENCRYPTION_KEY);
  const store = createDbStore(env.DATABASE_URL);
  const github = createGithubApp({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET,
  });

  const agent37For = (installation: InstallationRecord): Agent37Port => {
    if (installation.agent37KeyCiphertext === null) {
      throw new Error(`installation ${installation.id} has no Agent37 key`);
    }
    return createAgent37Client({ apiKey: decrypt(installation.agent37KeyCiphertext, key) });
  };

  const deps: ControllerDeps = {
    github,
    agent37For,
    store,
    bootstrapScript: BOOTSTRAP_SCRIPT,
    now: () => Date.now(),
  };

  const reconcileDeps: ReconcileDeps = {
    ...deps,
    github,
    store,
    startQueued: async (installation, job) =>
      handleQueued(deps, {
        installationId: installation.id,
        job: { id: job.id, labels: job.labels },
        repo: job.repo,
        repoIsPublic: job.repoIsPublic,
      }),
  };

  return { deps, github, reconcile: createReconcile(reconcileDeps) };
}
