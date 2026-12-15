import pMap from 'p-map';
import { z } from 'zod';
import { parseRunsOn } from '../core/label';
import type { GithubJob, GithubRequester } from './app';

/**
 * Reading queued jobs without exhausting the installation budget.
 *
 * The old read fanned out over every installed repo (28 repos x 2 run queries + 1 repo list) every
 * minute, about 57 requests, most of it for idle repos. Here the installation repo list is cached
 * (conditional, so a refresh usually costs nothing), and a scan takes an explicit repo subset, so a
 * reconcile pass pays only for repos with activity.
 */

export type QueueRepo = { owner: string; name: string; private: boolean };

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
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      created_at: z.string(),
      head_repository: z.object({ full_name: z.string() }).nullish(),
    }),
  ),
});

const jobSchema = z.object({
  id: z.number(),
  status: z.string(),
  labels: z.array(z.string()),
});

const jobsSchema = z.object({
  jobs: z.array(jobSchema),
});

/** One queued run page is enough for the controller: a busy repo refills on the next minute. */
const QUEUED_RUN_PAGE = 20;
/** A still-queued job whose run already moved on is invisible to a status=queued query. */
const QUEUED_RUN_STATUSES = ['queued', 'in_progress'] as const;
/** Job lists fetched at once per repo; one CI burst has several active runs. */
const RUN_JOBS_CONCURRENCY = 8;
/** Re-read the installation repo list at most this often; within it, scans use the cache. */
const REPO_CACHE_MS = 10 * 60_000;

type CachedRepos = { repos: QueueRepo[]; etag: string | null; at: number };
const repoCache = new Map<number, CachedRepos>();

/** The many queued runbox jobs across the given repos, keeping only queued `runs-on` jobs. */
export async function fetchQueuedJobs(
  octokit: GithubRequester,
  repos: QueueRepo[],
): Promise<GithubJob[]> {
  const queued: GithubJob[] = [];
  for (const repo of repos) {
    const owner = repo.owner;
    const runPages = await Promise.all(
      QUEUED_RUN_STATUSES.map((status) =>
        octokit.request('GET /repos/{owner}/{repo}/actions/runs', {
          owner,
          repo: repo.name,
          status,
          per_page: QUEUED_RUN_PAGE,
        }),
      ),
    );
    const runs = new Map<number, { createdAt: string; headRepoFullName: string | null }>();
    for (const page of runPages) {
      for (const run of queuedRunsSchema.parse(page.data).workflow_runs) {
        runs.set(run.id, {
          createdAt: run.created_at,
          headRepoFullName: run.head_repository?.full_name ?? null,
        });
      }
    }
    const runJobs = await pMap(
      runs,
      async ([runId, run]) => {
        const jobsResponse = await octokit.request(
          'GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs',
          { owner, repo: repo.name, run_id: runId, per_page: 100 },
        );
        return jobsSchema
          .parse(jobsResponse.data)
          .jobs.filter((job) => job.status === 'queued' && parseRunsOn(job.labels) !== null)
          .map((job) => ({
            id: job.id,
            labels: job.labels,
            owner,
            repo: repo.name,
            repoIsPublic: !repo.private,
            runId,
            createdAt: Date.parse(run.createdAt),
            headRepoFullName: run.headRepoFullName,
          }));
      },
      { concurrency: RUN_JOBS_CONCURRENCY },
    );
    queued.push(...runJobs.flat());
  }
  return queued;
}

/**
 * The installation's repos, cached for a few minutes. The refresh sends `If-None-Match` with the
 * last ETag, and GitHub answers `304` (which does not count against the rate limit) when nothing
 * changed, so a steady-state installation pays about one request per cache window, not per minute.
 */
export async function listInstallationRepos(
  octokit: GithubRequester,
  installationId: number,
  now: number,
): Promise<QueueRepo[]> {
  const cached = repoCache.get(installationId);
  if (cached !== undefined && now - cached.at < REPO_CACHE_MS) return cached.repos;
  const headers: Record<string, string> = {};
  if (cached?.etag != null) headers['if-none-match'] = cached.etag;
  try {
    const response = await octokit.request('GET /installation/repositories', {
      per_page: 100,
      headers,
    });
    const repos = installationReposSchema.parse(response.data).repositories.map((repo) => ({
      owner: repo.owner.login,
      name: repo.name,
      private: repo.private,
    }));
    repoCache.set(installationId, { repos, etag: response.headers?.etag ?? null, at: now });
    return repos;
  } catch (error) {
    // 304 Not Modified: the cache is still current, so refresh its age and reuse it.
    if ((error as { status?: number }).status === 304 && cached !== undefined) {
      cached.at = now;
      return cached.repos;
    }
    throw error;
  }
}

/** Forgets a cached repo list; a test, or the `installation_repositories` webhook, can call it. */
export function invalidateInstallationRepos(installationId: number): void {
  repoCache.delete(installationId);
}

/**
 * The installation's queued runbox jobs. `repos` limits the scan to those `owner/repo` values (the
 * repos with activity); undefined scans the cached repo list, an empty list scans nothing. The repo
 * list is still read from the cache to learn each repo's visibility, at no extra request inside the
 * cache window.
 */
export async function fetchInstallationQueuedJobs(
  octokit: GithubRequester,
  installationId: number,
  now: number,
  repos?: string[],
): Promise<GithubJob[]> {
  if (repos !== undefined && repos.length === 0) return [];
  const all = await listInstallationRepos(octokit, installationId, now);
  const targets =
    repos === undefined ? all : all.filter((repo) => repos.includes(`${repo.owner}/${repo.name}`));
  return fetchQueuedJobs(octokit, targets);
}
