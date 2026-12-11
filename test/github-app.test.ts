import { describe, expect, test } from 'bun:test';
import { fetchQueuedJobs, type GithubRequester, resolveForkRun } from '../src/github/app';

/** A stand-in for Octokit whose per-route handler can throw to simulate an API error. */
const requester = (
  handler: (route: string, params: Record<string, unknown> | undefined) => unknown,
): GithubRequester => ({
  async request(route, params) {
    return { data: handler(route, params) };
  },
});

describe('fetchQueuedJobs', () => {
  test('reads queued and in_progress runs, keeping only queued runbox jobs', async () => {
    const statuses: string[] = [];
    const octokit = requester((route, params) => {
      if (route === 'GET /installation/repositories') {
        return { repositories: [{ name: 'widgets', private: false, owner: { login: 'acme' } }] };
      }
      if (route === 'GET /repos/{owner}/{repo}/actions/runs') {
        statuses.push(String(params?.status));
        if (params?.status === 'queued') {
          return {
            workflow_runs: [
              {
                id: 900,
                created_at: '2026-12-09T10:00:00Z',
                head_repository: { full_name: 'acme/widgets' },
              },
            ],
          };
        }
        return {
          workflow_runs: [{ id: 901, created_at: '2026-12-09T10:05:00Z', head_repository: null }],
        };
      }
      if (route === 'GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs') {
        if (params?.run_id === 900) {
          return {
            jobs: [
              { id: 55, status: 'queued', labels: ['self-hosted', 'runbox'] },
              { id: 56, status: 'in_progress', labels: ['runbox'] },
            ],
          };
        }
        return {
          jobs: [
            { id: 57, status: 'queued', labels: ['runbox'] },
            { id: 58, status: 'queued', labels: ['ubuntu-latest'] },
          ],
        };
      }
      throw new Error(`unexpected route ${route}`);
    });

    const jobs = await fetchQueuedJobs(octokit);

    // Both statuses are read, so a queued job in an already-in_progress run (job 57) is found.
    expect(statuses.sort()).toEqual(['in_progress', 'queued']);
    expect(jobs.map((job) => job.id)).toEqual([55, 57]);
    expect(jobs.map((job) => job.runId)).toEqual([900, 901]);
    expect(jobs[0]).toMatchObject({ owner: 'acme', repo: 'widgets', repoIsPublic: true });
    // The run list's head repository rides along, so the fork check needs no extra lookup.
    expect(jobs.map((job) => job.headRepoFullName)).toEqual(['acme/widgets', null]);
  });
});

describe('resolveForkRun', () => {
  const input = { owner: 'acme', repo: 'widgets', runId: 1 };

  test('reads the run head and returns not-fork when it matches the repo', async () => {
    let attempts = 0;
    const octokit = requester(() => {
      attempts += 1;
      return { head_repository: { full_name: 'acme/widgets' } };
    });

    expect(await resolveForkRun(octokit, input)).toBe(false);
    expect(attempts).toBe(1);
  });

  test('retries once, then reads a fork head on the second attempt', async () => {
    let attempts = 0;
    const octokit = requester(() => {
      attempts += 1;
      if (attempts === 1) throw new Error('boom');
      return { head_repository: { full_name: 'stranger/widgets' } };
    });

    expect(await resolveForkRun(octokit, input)).toBe(true);
    expect(attempts).toBe(2);
  });

  test('treats a null head repository as a fork (deleted fork)', async () => {
    const octokit = requester(() => ({ head_repository: null }));
    expect(await resolveForkRun(octokit, input)).toBe(true);
  });

  test('returns null when both attempts fail and no payload head is available', async () => {
    let attempts = 0;
    const octokit = requester(() => {
      attempts += 1;
      throw new Error('boom');
    });

    expect(await resolveForkRun(octokit, input)).toBeNull();
    expect(attempts).toBe(2);
  });

  test('decides not-fork from a known head repository without a lookup', async () => {
    let requests = 0;
    const octokit = requester(() => {
      requests += 1;
      throw new Error('Not Found');
    });

    expect(await resolveForkRun(octokit, { ...input, headRepoFullName: 'acme/widgets' })).toBe(
      false,
    );
    expect(requests).toBe(0);
  });

  test('decides fork from a known head repository without a lookup', async () => {
    let requests = 0;
    const octokit = requester(() => {
      requests += 1;
      return { head_repository: { full_name: 'acme/widgets' } };
    });

    expect(await resolveForkRun(octokit, { ...input, headRepoFullName: 'stranger/widgets' })).toBe(
      true,
    );
    expect(requests).toBe(0);
  });
});
