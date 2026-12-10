import { describe, expect, test } from 'bun:test';
import type { Agent37Port, Agent37Vm } from '../src/agent37/client';
import type { GithubJob } from '../src/github/app';
import type { ControllerSettings } from '../src/service/on-workflow-job';
import { createReconcile, type ReconcileDeps } from '../src/service/reconcile';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

type Runner = { id: number; name: string; busy: boolean };

const fakeAgent37 = (
  vms: Agent37Vm[],
): Agent37Port & {
  deleted: string[];
  started: string[];
  stopped: string[];
  created: Agent37Vm[];
} => {
  const deleted: string[] = [];
  const started: string[] = [];
  const stopped: string[] = [];
  const created: Agent37Vm[] = [];
  return {
    deleted,
    started,
    stopped,
    created,
    async createVm({ name, metadata }) {
      const vm = { id: `vm-${name}`, name, status: 'running', createdAt: NOW, metadata };
      created.push(vm);
      vms.push(vm);
      return vm;
    },
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async deleteVm(id) {
      deleted.push(id);
    },
    async startVm(id) {
      started.push(id);
    },
    async stopVm(id) {
      stopped.push(id);
    },
    async updateMetadata() {},
    async listVms({ prefix }) {
      return vms.filter((vm) => vm.name.startsWith(prefix));
    },
    async getTemplate() {
      return null;
    },
    async createTemplate() {
      throw new Error('not used');
    },
    async updateTemplate() {
      throw new Error('not used');
    },
  };
};

const setup = (options: {
  installations?: number[];
  vms?: Agent37Vm[];
  runners?: Record<string, Runner[] | 'error'>;
  queued?: GithubJob[];
  deleteRunnerFails?: boolean;
  settings?: Partial<ControllerSettings>;
}) => {
  const agent37 = fakeAgent37(options.vms ?? []);
  const deletedRunners: Array<{ repo: string; runnerId: number }> = [];
  const runnerCalls: string[] = [];
  const started: number[] = [];
  const deps: ReconcileDeps = {
    github: {
      async listInstallations() {
        return options.installations ?? [7];
      },
      async listQueuedJobs() {
        return options.queued ?? [];
      },
      async listRunners({ owner, repo }) {
        const key = `${owner}/${repo}`;
        runnerCalls.push(key);
        const entry = options.runners?.[key];
        if (entry === 'error') throw new Error('boom');
        return entry ?? [];
      },
      async deleteRunner({ owner, repo, runnerId }) {
        if (options.deleteRunnerFails) throw new Error('runner is busy');
        deletedRunners.push({ repo: `${owner}/${repo}`, runnerId });
      },
    },
    agent37,
    settings: {
      maxVms: 10,
      allowPublicRepos: false,
      appId: 123,
      pool: [],
      image: 'img',
      perfShare: 0,
      ...options.settings,
    },
    async startQueued(_installationId, job) {
      started.push(job.id);
      return { kind: 'started', vmName: `runbox-${job.id}`, spec: { cpu: 4, mem: 8, disk: 30 } };
    },
  };
  return { agent37, deletedRunners, runnerCalls, started, deps };
};

const vm = (overrides: Partial<Agent37Vm> = {}): Agent37Vm => ({
  id: 'vm-1',
  name: 'runbox-42',
  status: 'running',
  createdAt: NOW - MINUTE,
  metadata: {
    runbox: '1',
    job_id: '42',
    repo: 'acme/widgets',
    installation_id: '7',
    label: 'runbox',
    app_id: '123',
  },
  ...overrides,
});

const queuedJob = (overrides: Partial<GithubJob> = {}): GithubJob => ({
  id: 55,
  labels: ['self-hosted', 'runbox'],
  owner: 'acme',
  repo: 'widgets',
  repoIsPublic: false,
  runId: 900,
  createdAt: NOW,
  ...overrides,
});

describe('reconcile reap', () => {
  test('deletes the runner and the VM whose runner went idle past the grace window', async () => {
    const { agent37, deletedRunners, deps } = setup({
      vms: [vm({ createdAt: NOW - 16 * MINUTE })],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-42', busy: false }] },
    });
    const summary = await createReconcile(deps)(NOW);

    expect(summary.deleted).toEqual([{ vmName: 'runbox-42', reason: 'idle' }]);
    expect(deletedRunners).toEqual([{ repo: 'acme/widgets', runnerId: 11 }]);
    expect(agent37.deleted).toEqual(['vm-1']);
  });

  test('keeps the VM when its idle runner cannot be deleted (a job just took it)', async () => {
    const { agent37, deps } = setup({
      vms: [vm({ createdAt: NOW - 16 * MINUTE })],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-42', busy: false }] },
      deleteRunnerFails: true,
    });
    const summary = await createReconcile(deps)(NOW);

    expect(agent37.deleted).toEqual([]);
    expect(summary.deleted).toEqual([]);
    expect(summary.errors).toHaveLength(1);
  });

  test('never reaps a VM whose runner is busy', async () => {
    const { agent37, deps } = setup({
      vms: [vm({ createdAt: NOW - 16 * MINUTE })],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-42', busy: true }] },
    });
    const summary = await createReconcile(deps)(NOW);

    expect(summary.deleted).toEqual([]);
    expect(agent37.deleted).toEqual([]);
  });

  test('reaps a VM with no runner after the grace window (lost webhook)', async () => {
    const { agent37, deps } = setup({
      vms: [vm({ createdAt: NOW - 11 * MINUTE })],
      runners: { 'acme/widgets': [] },
    });
    const summary = await createReconcile(deps)(NOW);

    expect(summary.deleted).toEqual([{ vmName: 'runbox-42', reason: 'no-runner' }]);
    expect(agent37.deleted).toEqual(['vm-1']);
  });

  test('keeps a young VM that has not registered its runner yet', async () => {
    const { deps } = setup({ vms: [vm()], runners: { 'acme/widgets': [] } });
    const summary = await createReconcile(deps)(NOW);
    expect(summary.deleted).toEqual([]);
  });

  test('deletes a busy VM past the max lifetime, with its runner', async () => {
    const { agent37, deletedRunners, deps } = setup({
      vms: [vm({ createdAt: NOW - 6 * 60 * MINUTE - 1 })],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-42', busy: true }] },
    });
    const summary = await createReconcile(deps)(NOW);

    expect(summary.deleted).toEqual([{ vmName: 'runbox-42', reason: 'max-lifetime' }]);
    expect(deletedRunners).toEqual([{ repo: 'acme/widgets', runnerId: 11 }]);
    expect(agent37.deleted).toEqual(['vm-1']);
  });

  test('leaves VMs alone when the runner list cannot be read', async () => {
    const { agent37, deps } = setup({
      vms: [vm({ createdAt: NOW - 2 * MINUTE })],
      runners: { 'acme/widgets': 'error' },
    });
    const summary = await createReconcile(deps)(NOW);

    expect(summary.deleted).toEqual([]);
    expect(agent37.deleted).toEqual([]);
    expect(summary.errors).toContain('runners acme/widgets: boom');
  });

  test('fetches each repo runner list once for many VMs', async () => {
    const { runnerCalls, deps } = setup({
      vms: [vm(), vm({ id: 'vm-2', name: 'runbox-43' })],
      runners: { 'acme/widgets': [] },
    });
    await createReconcile(deps)(NOW);
    expect(runnerCalls).toEqual(['acme/widgets']);
  });
});

describe('reconcile adopt', () => {
  test('starts every queued job when no VM exists', async () => {
    const { started, deps } = setup({
      queued: [queuedJob({ id: 55 }), queuedJob({ id: 56 })],
    });
    const summary = await createReconcile(deps)(NOW);

    expect(started).toEqual([55, 56]);
    expect(summary.started).toBe(2);
  });

  test('starts only the deficit below an idle VM', async () => {
    const { started, deps } = setup({
      vms: [
        vm({
          id: 'vm-90',
          name: 'runbox-90',
          metadata: {
            runbox: '1',
            job_id: '90',
            repo: 'acme/widgets',
            installation_id: '7',
            label: 'runbox',
            app_id: '123',
          },
        }),
      ],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-90', busy: false }] },
      queued: [queuedJob({ id: 55 }), queuedJob({ id: 56 }), queuedJob({ id: 57 })],
    });
    const summary = await createReconcile(deps)(NOW);

    expect(started).toEqual([55, 56]);
    expect(summary.started).toBe(2);
  });

  test('does not start a job that already has its trigger VM', async () => {
    const { started, deps } = setup({
      vms: [vm({ name: 'runbox-55' })],
      runners: { 'acme/widgets': [] },
      queued: [queuedJob({ id: 55 }), queuedJob({ id: 56 })],
    });
    await createReconcile(deps)(NOW);

    expect(started).toEqual([56]);
  });

  test('ignores queued jobs without a runbox label', async () => {
    const { started, deps } = setup({
      queued: [queuedJob({ id: 55, labels: ['ubuntu-latest'] })],
    });
    await createReconcile(deps)(NOW);
    expect(started).toEqual([]);
  });

  test('starts deferred jobs oldest first', async () => {
    const { started, deps } = setup({
      queued: [
        queuedJob({ id: 60, createdAt: NOW }),
        queuedJob({ id: 58, createdAt: NOW - 10 * MINUTE }),
        queuedJob({ id: 59, createdAt: NOW - 5 * MINUTE }),
      ],
    });
    await createReconcile(deps)(NOW);
    expect(started).toEqual([58, 59, 60]);
  });
});

describe('reconcile scoping', () => {
  test("does not reap another deployment's VM", async () => {
    const { agent37, deps } = setup({
      vms: [vm({ createdAt: NOW - 7 * 60 * MINUTE, metadata: { app_id: '456' } })],
    });
    const summary = await createReconcile(deps)(NOW);

    expect(agent37.deleted).toEqual([]);
    expect(summary.deleted).toEqual([]);
  });

  test("does not count another deployment's VM as supply", async () => {
    const { started, deps } = setup({
      vms: [
        vm({
          id: 'vm-90',
          name: 'runbox-90',
          metadata: {
            runbox: '1',
            job_id: '90',
            repo: 'acme/widgets',
            installation_id: '7',
            label: 'runbox',
            app_id: '456',
          },
        }),
      ],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-90', busy: false }] },
      queued: [queuedJob({ id: 55 })],
    });
    const summary = await createReconcile(deps)(NOW);

    expect(started).toEqual([55]);
    expect(summary.started).toBe(1);
  });
});

const poolVm = (overrides: Partial<Agent37Vm> = {}): Agent37Vm => ({
  id: 'pool-1',
  name: 'runbox-pool-1',
  status: 'stopped',
  createdAt: NOW - MINUTE,
  metadata: {
    runbox: '1',
    app_id: '123',
    pool: '1',
    label: 'runbox',
    image: 'img',
    state: 'stopped',
  },
  ...overrides,
});

describe('reconcile pool', () => {
  test('refills the configured pool with stopped-ready VMs', async () => {
    const { agent37, deps } = setup({
      settings: {
        pool: [{ count: 2, label: 'runbox', spec: { cpu: 4, mem: 8, disk: 30 } }],
        image: 'img',
      },
    });
    await createReconcile(deps)(NOW);

    expect(agent37.created).toHaveLength(2);
    expect(agent37.created[0]?.metadata).toMatchObject({
      pool: '1',
      label: 'runbox',
      image: 'img',
      state: 'booting',
      app_id: '123',
      vm_type: 'vm',
    });
  });

  test('refills a full performance share with performance VMs and records the type', async () => {
    const { agent37, deps } = setup({
      settings: {
        pool: [{ count: 1, label: 'runbox', spec: { cpu: 4, mem: 8, disk: 30 } }],
        image: 'img',
        perfShare: 1,
      },
    });
    await createReconcile(deps)(NOW);

    expect(agent37.created).toHaveLength(1);
    expect(agent37.created[0]?.metadata?.vm_type).toBe('performance');
  });

  test('stops a booting pool VM once docker is ready', async () => {
    const { agent37, deps } = setup({
      vms: [poolVm({ status: 'running', createdAt: NOW - MINUTE })],
      settings: { image: 'img' },
    });
    await createReconcile(deps)(NOW);
    expect(agent37.stopped).toEqual(['pool-1']);
  });

  test('deletes a pool VM built from another image', async () => {
    const { agent37, deps } = setup({
      vms: [poolVm({ metadata: { ...poolVm().metadata, image: 'old' } })],
      settings: { image: 'img' },
    });
    const summary = await createReconcile(deps)(NOW);
    expect(agent37.deleted).toEqual(['pool-1']);
    expect(summary.deleted).toContainEqual({
      vmName: 'runbox-pool-1',
      reason: 'pool-image-changed',
    });
  });

  test('never reaps a stopped pool VM for having no runner', async () => {
    const { agent37, deps } = setup({
      vms: [poolVm({ createdAt: NOW - 20 * MINUTE })],
      settings: { image: 'img' },
    });
    const summary = await createReconcile(deps)(NOW);
    expect(agent37.deleted).toEqual([]);
    expect(summary.deleted).toEqual([]);
  });

  test('does not adopt a job a claimed pool VM already runs', async () => {
    const { started, deps } = setup({
      vms: [
        poolVm({
          status: 'running',
          metadata: {
            runbox: '1',
            app_id: '123',
            pool: '1',
            label: 'runbox',
            image: 'img',
            state: 'claimed',
            job_id: '55',
            repo: 'acme/widgets',
          },
        }),
      ],
      settings: { image: 'img' },
      queued: [queuedJob({ id: 55 })],
    });
    await createReconcile(deps)(NOW);
    expect(started).toEqual([]);
  });
});
