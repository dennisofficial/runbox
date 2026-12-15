import { App } from '@octokit/app';
import { Webhooks } from '@octokit/webhooks';
import { z } from 'zod';
import { isForkRun as forkRun } from '../core/decide';
import { fetchInstallationQueuedJobs } from './queue';

export { fetchQueuedJobs } from './queue';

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
  /** The run's head repository from the run list, so the fork check needs no extra lookup. */
  headRepoFullName: string | null;
};

export type GithubRunner = {
  id: number;
  name: string;
  busy: boolean;
};

/** One job, as the jobs API reports it: enough to re-queue a displaced job. */
export type GithubJobDetail = {
  id: number;
  status: string;
  labels: string[];
  runId: number;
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
    /** The run's head repository, when the webhook payload carries it; used if the API fails. */
    headRepoFullName?: string | null;
  }): Promise<boolean | null>;
  listQueuedJobs(input: { installationId: number; repos?: string[] }): Promise<GithubJob[]>;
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
  deleteRunnerByName(input: {
    installationId: number;
    owner: string;
    repo: string;
    name: string;
  }): Promise<void>;
  getJob(input: {
    installationId: number;
    owner: string;
    repo: string;
    jobId: number;
  }): Promise<GithubJobDetail>;
  listInstallations(): Promise<number[]>;
  describeApp(): Promise<AppStatus>;
  /** Requests made since the last reset, and the last `x-ratelimit-remaining` seen, for logging. */
  budget(): { requests: number; remaining: number | null };
  resetBudget(): void;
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

const jobDetailSchema = z.object({
  id: z.number(),
  status: z.string(),
  labels: z.array(z.string()),
  run_id: z.number(),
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

/** The slice of an Octokit instance these queries use, so tests can inject a fake one. */
export type GithubRequester = {
  request(
    route: string,
    parameters?: Record<string, unknown>,
  ): Promise<{ data: unknown; status?: number; headers?: Record<string, string> }>;
};

/**
 * The GitHub App is built once per process and kept at module scope, so its installation-token
 * cache survives between requests instead of fetching a token on every webhook. `@octokit/app`
 * refreshes the cached token before it expires, so a stale token is never reused.
 */
let sharedApp: { signature: string; app: App } | null = null;
const appFor = (appId: number, privateKey: string): App => {
  const signature = `${appId}:${privateKey}`;
  if (sharedApp !== null && sharedApp.signature === signature) return sharedApp.app;
  const app = new App({ appId, privateKey });
  sharedApp = { signature, app };
  return app;
};

/**
 * Whether a run comes from a fork. A head repository the caller already holds (reconcile reads it
 * from the run list) decides without a lookup. Otherwise it reads the run, retrying once; when
 * both attempts fail the run is undecided (`null`), so the caller defers the job instead of
 * failing the webhook, and the next reconcile decides from the run list. A fork is never started.
 */
export async function resolveForkRun(
  octokit: GithubRequester,
  input: { owner: string; repo: string; runId: number; headRepoFullName?: string | null },
): Promise<boolean | null> {
  const repoFullName = `${input.owner}/${input.repo}`;
  // A head repository the caller already holds (from the run list) decides without a lookup, so
  // a run that GitHub briefly answers 404 for still starts.
  if (typeof input.headRepoFullName === 'string') {
    return forkRun({ headRepositoryFullName: input.headRepoFullName, repoFullName });
  }
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await octokit.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}', {
        owner: input.owner,
        repo: input.repo,
        run_id: input.runId,
      });
      const headRepository = runSchema.parse(response.data).head_repository ?? null;
      return forkRun({
        headRepositoryFullName: headRepository === null ? null : headRepository.full_name,
        repoFullName,
      });
    } catch (error) {
      lastError = error;
    }
  }
  const reason = lastError instanceof Error ? lastError.message : 'unknown error';
  console.log(
    `runbox: fork check undecided for run=${input.runId} repo=${repoFullName}: ${reason}`,
  );
  return null;
}

/** Raised when calls are refused locally because the installation is rate limited. */
export class RateLimitedError extends Error {
  constructor() {
    super('GitHub installation is rate limited: backing off until the reset time');
    this.name = 'RateLimitedError';
  }
}

export type RateLimitGate = {
  blocked(now: number): boolean;
  observe(error: unknown, now: number): void;
};

/** Records the reset time of a rate-limit response so later calls wait for it instead of retrying. */
export function createRateLimitGate(): RateLimitGate {
  let blockedUntil = 0;
  return {
    blocked(now) {
      return now < blockedUntil;
    },
    observe(error, now) {
      const reset = rateLimitResetMs(error, now);
      if (reset !== null && reset > now) blockedUntil = Math.max(blockedUntil, reset);
    },
  };
}

function isRateLimited403(message: string | undefined, headers: Record<string, string>): boolean {
  if (headers['x-ratelimit-remaining'] === '0') return true;
  if (headers['retry-after'] !== undefined) return true;
  return typeof message === 'string' && /rate limit/i.test(message);
}

/** Milliseconds until GitHub's rate limit resets, from a 403/429 response; null if not one. */
export function rateLimitResetMs(error: unknown, now: number): number | null {
  const e = error as {
    status?: number;
    message?: string;
    response?: { headers?: Record<string, string> };
  };
  if (e.status !== 403 && e.status !== 429) return null;
  const headers = e.response?.headers ?? {};
  if (e.status === 403 && !isRateLimited403(e.message, headers)) return null;
  const retryAfter = headers['retry-after'];
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return now + seconds * 1000;
  }
  const reset = headers['x-ratelimit-reset'];
  if (reset !== undefined) {
    const seconds = Number(reset);
    if (Number.isFinite(seconds)) return seconds * 1000;
  }
  return now + 60_000;
}

/** One gate per process: every request on a warm instance shares the same backoff window. */
const rateGate = createRateLimitGate();

/** Counts requests and keeps the last remaining quota, so the reconcile log shows the budget. */
export type RequestMeter = { requests: number; remaining: number | null };
const requestMeter: RequestMeter = { requests: 0, remaining: null };

/** Remembers `x-ratelimit-remaining` from a response or a thrown error, when GitHub sends it. */
function noteRemaining(meter: RequestMeter, headers: Record<string, string> | undefined): void {
  const raw = headers?.['x-ratelimit-remaining'];
  if (raw === undefined) return;
  const remaining = Number(raw);
  if (Number.isFinite(remaining)) meter.remaining = remaining;
}

/** Wraps a requester so each attempt against GitHub increments the meter and notes the quota. */
export function meterRequests(inner: GithubRequester, meter: RequestMeter): GithubRequester {
  return {
    async request(route, parameters) {
      meter.requests += 1;
      try {
        const response = await inner.request(route, parameters);
        noteRemaining(meter, response.headers);
        return response;
      } catch (error) {
        noteRemaining(
          meter,
          (error as { response?: { headers?: Record<string, string> } }).response?.headers,
        );
        throw error;
      }
    },
  };
}

/** Wraps a requester so it refuses calls locally while the installation is rate limited. */
export function guardRequest(
  inner: GithubRequester,
  gate: RateLimitGate,
  clock: () => number = Date.now,
): GithubRequester {
  return {
    async request(route, parameters) {
      const now = clock();
      if (gate.blocked(now)) throw new RateLimitedError();
      try {
        return await inner.request(route, parameters);
      } catch (error) {
        gate.observe(error, now);
        throw error;
      }
    },
  };
}

export function createGithubApp(input: {
  appId: number;
  privateKey: string;
  webhookSecret: string;
}): GithubPort {
  const app = appFor(input.appId, input.privateKey);
  const verifyWebhook = createWebhookVerifier(input.webhookSecret);

  const octokitFor = async (installationId: number) => {
    const now = Date.now();
    if (rateGate.blocked(now)) throw new RateLimitedError();
    const octokit = (await app.getInstallationOctokit(
      installationId,
    )) as unknown as GithubRequester;
    return guardRequest(meterRequests(octokit, requestMeter), rateGate);
  };

  return {
    verifyWebhook,

    budget() {
      return { requests: requestMeter.requests, remaining: requestMeter.remaining };
    },

    resetBudget() {
      requestMeter.requests = 0;
      requestMeter.remaining = null;
    },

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

    async isForkRun({ installationId, owner, repo, runId, headRepoFullName }) {
      const octokit = await octokitFor(installationId);
      return resolveForkRun(octokit, { owner, repo, runId, headRepoFullName });
    },

    async listQueuedJobs({ installationId, repos }) {
      const octokit = await octokitFor(installationId);
      return fetchInstallationQueuedJobs(octokit, installationId, Date.now(), repos);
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

    async deleteRunnerByName({ installationId, owner, repo, name }) {
      const octokit = await octokitFor(installationId);
      for (let page = 1; ; page += 1) {
        const response = await octokit.request('GET /repos/{owner}/{repo}/actions/runners', {
          owner,
          repo,
          per_page: 100,
          page,
        });
        const parsed = runnersSchema.parse(response.data);
        const match = parsed.runners.find((runner) => runner.name === name);
        if (match !== undefined) {
          try {
            await octokit.request('DELETE /repos/{owner}/{repo}/actions/runners/{runner_id}', {
              owner,
              repo,
              runner_id: match.id,
            });
          } catch (error) {
            // A runner already removed (ephemeral runner finished) is the success case.
            if ((error as { status?: number }).status === 404) return;
            throw error;
          }
          return;
        }
        if (parsed.runners.length < 100) return;
      }
    },

    async getJob({ installationId, owner, repo, jobId }) {
      const octokit = await octokitFor(installationId);
      const response = await octokit.request('GET /repos/{owner}/{repo}/actions/jobs/{job_id}', {
        owner,
        repo,
        job_id: jobId,
      });
      const job = jobDetailSchema.parse(response.data);
      return { id: job.id, status: job.status, labels: job.labels, runId: job.run_id };
    },

    async listInstallations() {
      const now = Date.now();
      if (rateGate.blocked(now)) throw new RateLimitedError();
      try {
        const response = await app.octokit.request('GET /app/installations', { per_page: 100 });
        return installationsSchema.parse(response.data).map((installation) => installation.id);
      } catch (error) {
        rateGate.observe(error, now);
        throw error;
      }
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
