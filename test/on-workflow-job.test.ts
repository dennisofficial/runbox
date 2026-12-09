import { describe, expect, test } from 'bun:test';
import type { Agent37Port, Agent37Vm } from '../src/agent37/client';
import {
  type ControllerDeps,
  handleCompleted,
  handleQueued,
  type InstallationRecord,
  type JobRecord,
} from '../src/service/on-workflow-job';

class FakeStore {
  installations = new Map<number, InstallationRecord>();
  jobs = new Map<number, JobRecord>();

  async getInstallation(id: number) {
    return this.installations.get(id) ?? null;
  }
  async countRunningVms(installationId: number) {
    return [...this.jobs.values()].filter(
      (job) =>
        job.installationId === installationId &&
        (job.status === 'starting' || job.status === 'running'),
    ).length;
  }
  async getJob(jobId: number) {
    return this.jobs.get(jobId) ?? null;
  }
  async saveJob(record: JobRecord) {
    this.jobs.set(record.jobId, record);
  }
  async updateJob(jobId: number, patch: Partial<JobRecord>) {
    const current = this.jobs.get(jobId);
    if (current === undefined) throw new Error(`no job ${jobId}`);
    this.jobs.set(jobId, { ...current, ...patch });
  }
}

type FakeAgent37 = Agent37Port & { created: Array<{ name: string; env: Record<string, string> }> };

const fakeAgent37 = (): FakeAgent37 => {
  const created: Array<{ name: string; env: Record<string, string> }> = [];
  const vms: Agent37Vm[] = [];
  return {
    created,
    async createVm({ name, env }) {
      created.push({ name, env });
      const vm = { id: `vm-${name}`, name, status: 'running', createdAt: 0 };
      vms.push(vm);
      return vm;
    },
    async exec() {
      return { exitCode: 0, stdout: 'RUNBOX_RUNNER_STARTED', stderr: '' };
    },
    async deleteVm(id) {
      const index = vms.findIndex((vm) => vm.id === id);
      if (index >= 0) vms.splice(index, 1);
    },
    async listVms() {
      return [...vms];
    },
  };
};

const setup = (options: { installation?: InstallationRecord | null } = {}) => {
  const store = new FakeStore();
  const installation: InstallationRecord = options.installation ?? {
    id: 7,
    agent37KeyCiphertext: 'v1:key',
    maxVms: 10,
    allowPublicRepos: false,
    enabled: true,
  };
  if (options.installation !== null) store.installations.set(installation.id, installation);
  const agent37 = fakeAgent37();
  const jitCalls: Array<{ name: string; labels: string[] }> = [];
  const deps: ControllerDeps = {
    github: {
      async generateJitConfig(input) {
        jitCalls.push({ name: input.name, labels: input.labels });
        return 'JIT-CONFIG';
      },
    },
    agent37For: () => agent37,
    store,
    bootstrapScript: '#!/usr/bin/env bash\necho hi\n',
    now: () => 1_000_000,
  };
  return { store, agent37, jitCalls, deps };
};

const queuedEvent = {
  installationId: 7,
  job: { id: 42, labels: ['self-hosted', 'ci'] },
  repo: 'acme/widgets',
  repoIsPublic: false,
};

describe('handleQueued', () => {
  test('creates one VM named ci-<job id>, generates JIT config, runs bootstrap', async () => {
    const { store, agent37, deps } = setup();
    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({
      kind: 'started',
      vmName: 'ci-42',
      spec: { cpu: 2, mem: 8, disk: 30 },
    });
    expect(agent37.created).toHaveLength(1);
    expect(agent37.created[0]?.name).toBe('ci-42');
    expect(agent37.created[0]?.env.RUNBOX_JIT).toBe('JIT-CONFIG');
    expect(store.jobs.get(42)?.status).toBe('running');
    expect(store.jobs.get(42)?.startedAt).toBe(1_000_000);
  });

  test('is idempotent: a second queued does not create a second VM', async () => {
    const { agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);
    const second = await handleQueued(deps, queuedEvent);

    expect(second).toEqual({ kind: 'already-started', vmName: 'ci-42' });
    expect(agent37.created).toHaveLength(1);
  });

  test('retries a skipped job when the settings change', async () => {
    const { store, deps } = setup();
    store.jobs.set(42, {
      jobId: 42,
      installationId: 7,
      repo: 'acme/widgets',
      vmName: '',
      spec: { cpu: 0, mem: 0, disk: 0 },
      status: 'skipped',
      skipReason: 'max-vms',
      queuedAt: 0,
      startedAt: null,
      completedAt: null,
      minutes: null,
    });
    const result = await handleQueued(deps, queuedEvent);
    expect(result.kind).toBe('started');
  });

  test('writes a skipped job row with the reason and creates nothing', async () => {
    const { store, agent37, deps } = setup({ installation: null });
    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({ kind: 'skipped', reason: 'installation-disabled' });
    expect(agent37.created).toHaveLength(0);
    expect(store.jobs.get(42)).toMatchObject({
      status: 'skipped',
      skipReason: 'installation-disabled',
      vmName: '',
    });
  });

  test('skips a public repo and records public-repo-blocked', async () => {
    const { store, agent37, deps } = setup();
    const result = await handleQueued(deps, { ...queuedEvent, repoIsPublic: true });
    expect(result).toEqual({ kind: 'skipped', reason: 'public-repo-blocked' });
    expect(agent37.created).toHaveLength(0);
    expect(store.jobs.get(42)?.skipReason).toBe('public-repo-blocked');
  });

  test('skips at max-vms', async () => {
    const { store, agent37, deps } = setup({
      installation: {
        id: 7,
        agent37KeyCiphertext: 'v1:key',
        maxVms: 1,
        allowPublicRepos: false,
        enabled: true,
      },
    });
    await handleQueued(deps, queuedEvent);
    const result = await handleQueued(deps, { ...queuedEvent, job: { id: 43, labels: ['ci'] } });
    expect(result).toEqual({ kind: 'skipped', reason: 'max-vms' });
    expect(agent37.created).toHaveLength(1);
    expect(store.jobs.get(43)?.skipReason).toBe('max-vms');
  });

  test('passes the job labels to the JIT config so GitHub routes the job', async () => {
    const { jitCalls, deps } = setup();
    await handleQueued(deps, queuedEvent);
    expect(jitCalls).toEqual([{ name: 'ci-42', labels: ['self-hosted', 'ci'] }]);
  });
});

describe('handleCompleted', () => {
  test('deletes the VM and records minutes', async () => {
    const { store, agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);
    const result = await handleCompleted(deps, {
      installationId: 7,
      job: {
        id: 42,
        startedAt: '2026-12-09T10:00:00Z',
        completedAt: '2026-12-09T10:04:30Z',
      },
    });

    expect(result).toEqual({ kind: 'deleted', vmName: 'ci-42', minutes: 5 });
    expect(await agent37.listVms({ prefix: 'ci-' })).toHaveLength(0);
    expect(store.jobs.get(42)).toMatchObject({ status: 'completed', minutes: 5 });
  });

  test('deletes the VM even when the job row is missing', async () => {
    const { agent37, deps } = setup();
    await agent37.createVm({
      name: 'ci-99',
      spec: { cpu: 2, mem: 8, disk: 30 },
      env: {},
      idempotencyKey: 'job-99',
    });
    const result = await handleCompleted(deps, {
      installationId: 7,
      job: { id: 99, startedAt: null, completedAt: null },
    });
    expect(result).toEqual({ kind: 'deleted', vmName: 'ci-99', minutes: 0 });
    expect(await agent37.listVms({ prefix: 'ci-' })).toHaveLength(0);
  });

  test('does nothing when the installation is unknown', async () => {
    const { deps } = setup({ installation: null });
    expect(
      await handleCompleted(deps, {
        installationId: 7,
        job: { id: 42, startedAt: null, completedAt: null },
      }),
    ).toEqual({ kind: 'skipped', reason: 'installation-disabled' });
  });
});
