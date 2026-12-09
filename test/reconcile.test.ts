import { describe, expect, test } from 'bun:test';
import type { Agent37Port, Agent37Vm } from '../src/agent37/client';
import type { JobLifecycle } from '../src/core/decide';
import { createReconcile, type ReconcileDeps } from '../src/service/reconcile';

const NOW = 1_800_000_000_000;

const fakeAgent37 = (vms: Agent37Vm[]): Agent37Port & { deleted: string[] } => {
  const deleted: string[] = [];
  return {
    deleted,
    async createVm() {
      throw new Error('not used');
    },
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async deleteVm(id) {
      deleted.push(id);
    },
    async listVms({ prefix }) {
      return vms.filter((vm) => vm.name.startsWith(prefix));
    },
  };
};

const setup = (options: {
  vms?: Agent37Vm[];
  statuses?: Record<number, JobLifecycle>;
  queued?: Array<{
    id: number;
    labels: string[];
    owner: string;
    repo: string;
    repoIsPublic: boolean;
  }>;
}) => {
  const agent37 = fakeAgent37(options.vms ?? []);
  const statuses = options.statuses ?? {};
  const statusCalls: Array<{ owner: string; repo: string; jobId: number }> = [];
  const started: number[] = [];
  const deps: ReconcileDeps = {
    github: {
      async listInstallations() {
        return [7];
      },
      async listQueuedJobs() {
        return options.queued ?? [];
      },
      async getJobStatus({ owner, repo, jobId }) {
        statusCalls.push({ owner, repo, jobId });
        return statuses[jobId] ?? 'queued';
      },
    },
    agent37,
    settings: { maxVms: 10, allowPublicRepos: false },
    async startQueued(_installationId, job) {
      started.push(job.id);
      return { kind: 'started', vmName: `runbox-${job.id}`, spec: { cpu: 4, mem: 8, disk: 30 } };
    },
  };
  return { agent37, statusCalls, started, deps };
};

const vm = (overrides: Partial<Agent37Vm> = {}): Agent37Vm => ({
  id: 'vm-1',
  name: 'runbox-42',
  status: 'running',
  createdAt: NOW - 60_000,
  metadata: { runbox: '1', job_id: '42', repo: 'acme/widgets', installation_id: '7' },
  ...overrides,
});

describe('reconcile', () => {
  test('reads the job from Agent37 metadata and reaps a completed job', async () => {
    const { agent37, statusCalls, deps } = setup({ vms: [vm()], statuses: { 42: 'completed' } });
    const summary = await createReconcile(deps)(NOW);

    expect(statusCalls).toEqual([{ owner: 'acme', repo: 'widgets', jobId: 42 }]);
    expect(summary.deleted).toEqual([{ vmName: 'runbox-42', reason: 'job-completed' }]);
    expect(agent37.deleted).toEqual(['vm-1']);
  });

  test('reaps a still-queued VM past the runner grace window', async () => {
    const old = vm({ createdAt: NOW - 11 * 60_000 });
    const { deps } = setup({ vms: [old], statuses: { 42: 'queued' } });
    const summary = await createReconcile(deps)(NOW);
    expect(summary.deleted).toEqual([{ vmName: 'runbox-42', reason: 'no-runner' }]);
  });

  test('keeps a young VM whose metadata is unusable', async () => {
    const { deps, statusCalls } = setup({ vms: [vm({ metadata: {} })] });
    const summary = await createReconcile(deps)(NOW);
    expect(statusCalls).toEqual([]);
    expect(summary.deleted).toEqual([]);
  });

  test('adopts queued jobs with no VM', async () => {
    const { started, deps } = setup({
      queued: [{ id: 55, labels: ['runbox'], owner: 'acme', repo: 'widgets', repoIsPublic: false }],
    });
    const summary = await createReconcile(deps)(NOW);
    expect(started).toEqual([55]);
    expect(summary.started).toBe(1);
  });
});
