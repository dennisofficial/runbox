import { App } from '@octokit/app';
import { Webhooks } from '@octokit/webhooks';
import { z } from 'zod';
import { isForkRun as forkRun } from '../core/decide';

/** GitHub side: webhook signature check, installation tokens, JIT runner config, queued jobs. */

export type GithubJob = {
  id: number;
  labels: string[];
  owner: string;
  repo: string;
  repoIsPublic: boolean;
  runId: number;
  /** Epoch ms the run was created; reconcile starts the oldest deferred job first. */
  createdAt: number;
};

export type GithubRunner = {
  id: number;
  name: string;
  busy: boolean;
};

export type GithubPort = {
  verifyWebhook(input: {
    headers: Record<string, string | undefined>;
    rawBody: string;
  }): Promise<{ name: string; payload: unknown } | null>;
  generateJitConfig(input: {
    installationId: number;
    owner: string;
    repo: string;
    name: string;
    labels: string[];
  }): Promise<string>;
  isForkRun(input: {
    installationId: number;
    owner: string;
    repo: string;
    runId: number;
  }): Promise<boolean>;
  listQueuedJobs(input: { installationId: number }): Promise<GithubJob[]>;
  listRunners(input: {
    installationId: number;
    owner: string;
    repo: string;
  }): Promise<GithubRunner[]>;
  deleteRunner(input: {
    installationId: number;
    owner: string;
    repo: string;
    runnerId: number;
  }): Promise<void>;
  listInstallations(): Promise<number[]>;
  describeApp(): Promise<AppStatus>;
};

export type AppStatus = {
  slug: string;
  owner: string;
  installations: Array<{ id: number; account: string; repositorySelection: string }>;
};

export type WebhookVerifier = GithubPort['verifyWebhook'];

export function createWebhookVerifier(secret: string): WebhookVerifier {
  const webhooks = new Webhooks({ secret });
  return async ({ headers, rawBody }) => {
    const signature = headers['x-hub-signature-256'];
    const name = headers['x-github-event'];
    if (signature === undefined || name === undefined) return null;
    if (!(await webhooks.verify(rawBody, signature))) return null;
    return { name, payload: JSON.parse(rawBody) as unknown };
  };
}

const jitResponseSchema = z.object({
  encoded_jit_config: z.string().min(1),
});

const installationReposSchema = z.object({
  repositories: z.array(
    z.object({
      name: z.string(),
      private: z.boolean(),
      owner: z.object({ login: z.string() }),
    }),
  ),
});

const queuedRunsSchema = z.object({
  workflow_runs: z.array(z.object({ id: z.number(), created_at: z.string() })),
});

const jobSchema = z.object({
  id: z.number(),
  status: z.string(),
  labels: z.array(z.string()),
});

const jobsSchema = z.object({
  jobs: z.array(jobSchema),
});

const runnersSchema = z.object({
  total_count: z.number().optional(),
  runners: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      busy: z.boolean(),
    }),
  ),
});

const installationsSchema = z.array(z.object({ id: z.number() }));

const appSchema = z.object({ slug: z.string(), owner: z.object({ login: z.string() }) });

const installationDetailsSchema = z.array(
  z.object({
    id: z.number(),
    account: z.object({ login: z.string() }).nullable(),
    repository_selection: z.string(),
  }),
);

const runSchema = z.object({
  head_repository: z.object({ full_name: z.string() }).nullish(),
});

/** One queued run page is enough for the controller: a busy repo refills on the next minute. */
const QUEUED_RUN_PAGE = 20;

export function createGithubApp(input: {
  appId: number;
  privateKey: string;
  webhookSecret: string;
}): GithubPort {
  const app = new App({ appId: input.appId, privateKey: input.privateKey });
  const verifyWebhook = createWebhookVerifier(input.webhookSecret);

  const octokitFor = async (installationId: number) => app.getInstallationOctokit(installationId);

  return {
    verifyWebhook,

    async generateJitConfig({ installationId, owner, repo, name, labels }) {
      const octokit = await octokitFor(installationId);
      const response = await octokit.request(
        'POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig',
        {
          owner,
          repo,
          name,
          runner_group_id: 1,
          labels,
          work_folder: '_work',
        },
      );
      return jitResponseSchema.parse(response.data).encoded_jit_config;
    },

    async isForkRun({ installationId, owner, repo, runId }) {
      const octokit = await octokitFor(installationId);
      const response = await octokit.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}', {
        owner,
        repo,
        run_id: runId,
      });
      const headRepository = runSchema.parse(response.data).head_repository ?? null;
      return forkRun({
        headRepositoryFullName: headRepository === null ? null : headRepository.full_name,
        repoFullName: `${owner}/${repo}`,
      });
    },

    async listQueuedJobs({ installationId }) {
      const octokit = await octokitFor(installationId);
      const reposResponse = await octokit.request('GET /installation/repositories', {
        per_page: 100,
      });
      const repos = installationReposSchema.parse(reposResponse.data).repositories;
      const queued: GithubJob[] = [];
      for (const repo of repos) {
        const owner = repo.owner.login;
        const runsResponse = await octokit.request('GET /repos/{owner}/{repo}/actions/runs', {
          owner,
          repo: repo.name,
          status: 'queued',
          per_page: QUEUED_RUN_PAGE,
        });
        const runs = queuedRunsSchema.parse(runsResponse.data).workflow_runs;
        for (const run of runs) {
          const jobsResponse = await octokit.request(
            'GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs',
            { owner, repo: repo.name, run_id: run.id, per_page: 100 },
          );
          for (const job of jobsSchema.parse(jobsResponse.data).jobs) {
            if (job.status !== 'queued') continue;
            queued.push({
              id: job.id,
              labels: job.labels,
              owner,
              repo: repo.name,
              repoIsPublic: !repo.private,
              runId: run.id,
              createdAt: Date.parse(run.created_at),
            });
          }
        }
      }
      return queued;
    },

    async listRunners({ installationId, owner, repo }) {
      const octokit = await octokitFor(installationId);
      const runners: GithubRunner[] = [];
      for (let page = 1; ; page += 1) {
        const response = await octokit.request('GET /repos/{owner}/{repo}/actions/runners', {
          owner,
          repo,
          per_page: 100,
          page,
        });
        const parsed = runnersSchema.parse(response.data);
        for (const runner of parsed.runners) {
          runners.push({ id: runner.id, name: runner.name, busy: runner.busy });
        }
        if (parsed.runners.length < 100) return runners;
      }
    },

    async deleteRunner({ installationId, owner, repo, runnerId }) {
      const octokit = await octokitFor(installationId);
      try {
        await octokit.request('DELETE /repos/{owner}/{repo}/actions/runners/{runner_id}', {
          owner,
          repo,
          runner_id: runnerId,
        });
      } catch (error) {
        // A runner already removed (ephemeral runner finished) is the success case.
        if ((error as { status?: number }).status === 404) return;
        throw error;
      }
    },

    async listInstallations() {
      const response = await app.octokit.request('GET /app/installations', { per_page: 100 });
      return installationsSchema.parse(response.data).map((installation) => installation.id);
    },

    async describeApp() {
      const appResponse = await app.octokit.request('GET /app');
      const installationsResponse = await app.octokit.request('GET /app/installations', {
        per_page: 100,
      });
      const details = appSchema.parse(appResponse.data);
      return {
        slug: details.slug,
        owner: details.owner.login,
        installations: installationDetailsSchema.parse(installationsResponse.data).map((row) => ({
          id: row.id,
          account: row.account?.login ?? 'unknown',
          repositorySelection: row.repository_selection,
        })),
      };
    },
  };
}
