import { describe, expect, test } from 'bun:test';
import { Agent37Error, type Agent37Port, type Agent37Vm } from '../src/agent37/client';
import {
  type ControllerDeps,
  type ControllerSettings,
  handleCompleted,
  handleQueued,
} from '../src/service/on-workflow-job';

type Created = {
  name: string;
  type: string;
  env: Record<string, string>;
  metadata: Record<string, string>;
};

type FakeAgent37 = Agent37Port & {
  created: Created[];
  started: string[];
  metadataUpdates: Array<{ id: string; metadata: Record<string, string> }>;
};

const fakeAgent37 = (seed: Agent37Vm[] = []): FakeAgent37 => {
  const created: Created[] = [];
  const started: string[] = [];
  const metadataUpdates: Array<{ id: string; metadata: Record<string, string> }> = [];
  const vms: Agent37Vm[] = [...seed];
  return {
    created,
    started,
    metadataUpdates,
    async createVm({ name, type, env, metadata }) {
      created.push({ name, type, env, metadata });
      const vm = { id: `vm-${name}`, name, status: 'running', createdAt: 0, metadata };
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
    async startVm(id) {
      started.push(id);
    },
    async stopVm() {},
    async updateMetadata(id, metadata) {
      metadataUpdates.push({ id, metadata });
    },
    async listVms({ prefix }) {
      return vms.filter((vm) => vm.name.startsWith(prefix));
    },
    async getTemplate() {
      return null;
    },
    async createTemplate() {
      throw new Error('createTemplate is not used by the controller');
    },
    async updateTemplate() {
      throw new Error('updateTemplate is not used by the controller');
    },
  };
};

const setup = (
  options: {
    settings?: Partial<ControllerSettings>;
    agent37?: FakeAgent37;
    forkRun?: boolean;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
) => {
  const agent37 = options.agent37 ?? fakeAgent37();
  const jitCalls: Array<{ name: string; labels: string[] }> = [];
  const settings: ControllerSettings = {
    maxVms: 10,
    allowPublicRepos: false,
    appId: 123,
    pool: [],
    image: 'img',
    perfShare: 0,
    ...options.settings,
  };
  const ensureCalls: string[] = [];
  const deps: ControllerDeps = {
    github: {
      async generateJitConfig(input) {
        jitCalls.push({ name: input.name, labels: input.labels });
        return 'JIT-CONFIG';
      },
      async isForkRun() {
        return options.forkRun ?? false;
      },
    },
    agent37,
    settings,
    bootstrapScript: '#!/usr/bin/env bash\necho hi\n',
    ensureTemplate: async () => {
      ensureCalls.push('ensure');
    },
    now: options.now ?? (() => 1_000_000),
    sleep: options.sleep ?? (async () => {}),
  };
  return { agent37, jitCalls, ensureCalls, deps };
};

const queuedEvent = {
  installationId: 7,
  job: { id: 42, labels: ['self-hosted', 'runbox'] },
  repo: 'acme/widgets',
  repoIsPublic: false,
  runId: 900,
};

describe('handleQueued', () => {
  test('creates one VM named runbox-<job id>, generates JIT config, runs bootstrap', async () => {
    const { agent37, deps } = setup();
    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({
      kind: 'started',
      vmName: 'runbox-42',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
    expect(agent37.created).toHaveLength(1);
    expect(agent37.created[0]?.name).toBe('runbox-42');
    expect(agent37.created[0]?.env.RUNBOX_JIT).toBe('JIT-CONFIG');
  });

  test('sets instance metadata so reconcile can map the VM to its runner', async () => {
    const { agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);
    expect(agent37.created[0]?.metadata).toEqual({
      runbox: '1',
      job_id: '42',
      repo: 'acme/widgets',
      installation_id: '7',
      label: 'runbox',
      app_id: '123',
      vm_type: 'vm',
    });
  });

  test('records the performance type in metadata, env and the create call', async () => {
    const { agent37, deps } = setup({ settings: { perfShare: 1 } });
    await handleQueued(deps, queuedEvent);

    expect(agent37.created[0]?.type).toBe('performance');
    expect(agent37.created[0]?.env.RUNBOX_VM_TYPE).toBe('performance');
    expect(agent37.created[0]?.metadata.vm_type).toBe('performance');
  });

  test('is idempotent: a second queued does not create a second VM', async () => {
    const { agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);
    const second = await handleQueued(deps, queuedEvent);

    expect(second).toEqual({ kind: 'already-started', vmName: 'runbox-42' });
    expect(agent37.created).toHaveLength(1);
  });

  test('treats a create conflict (409) as already started', async () => {
    const agent37 = fakeAgent37();
    agent37.listVms = async () => [];
    agent37.createVm = async () => {
      throw new Agent37Error('agent37 create runbox-42 -> 409', 409);
    };
    const { deps } = setup({ agent37 });
    expect(await handleQueued(deps, queuedEvent)).toEqual({
      kind: 'already-started',
      vmName: 'runbox-42',
    });
  });

  test('heals a missing template: ensures once, then retries the create once', async () => {
    const agent37 = fakeAgent37();
    const realCreate = agent37.createVm.bind(agent37);
    let attempts = 0;
    agent37.createVm = async (input) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Agent37Error('agent37 create runbox-42 -> 400 unknown template', 400);
      }
      return realCreate(input);
    };
    const { deps, ensureCalls } = setup({ agent37 });

    expect(await handleQueued(deps, queuedEvent)).toEqual({
      kind: 'started',
      vmName: 'runbox-42',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
    expect(ensureCalls).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(agent37.created).toHaveLength(1);
  });

  test('gives up after one heal when the retry still fails', async () => {
    const agent37 = fakeAgent37();
    let attempts = 0;
    agent37.createVm = async () => {
      attempts += 1;
      throw new Agent37Error('agent37 create runbox-42 -> 400', 400);
    };
    const { deps, ensureCalls } = setup({ agent37 });

    await expect(handleQueued(deps, queuedEvent)).rejects.toBeInstanceOf(Agent37Error);
    expect(ensureCalls).toHaveLength(1);
    expect(attempts).toBe(2);
  });

  test('skips a public repo without creating a VM', async () => {
    const { agent37, deps } = setup();
    const result = await handleQueued(deps, { ...queuedEvent, repoIsPublic: true });
    expect(result).toEqual({ kind: 'skipped', reason: 'public-repo-blocked' });
    expect(agent37.created).toHaveLength(0);
  });

  test('skips a job whose run comes from a fork without creating a VM', async () => {
    const { agent37, jitCalls, deps } = setup({ forkRun: true });
    const result = await handleQueued(deps, queuedEvent);
    expect(result).toEqual({ kind: 'skipped', reason: 'fork' });
    expect(agent37.created).toHaveLength(0);
    expect(jitCalls).toHaveLength(0);
  });

  test('counts live runbox VMs from Agent37 for the max-vms limit', async () => {
    const { agent37, deps } = setup({ settings: { maxVms: 1 } });
    await handleQueued(deps, queuedEvent);
    const result = await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 43, labels: ['runbox'] },
    });
    expect(result).toEqual({ kind: 'deferred', reason: 'max-vms' });
    expect(agent37.created).toHaveLength(1);
  });

  test('a create that races past the pre-check deletes itself when over the limit', async () => {
    const agent37 = fakeAgent37();
    const realList = agent37.listVms.bind(agent37);
    let calls = 0;
    agent37.listVms = async (input) => {
      calls += 1;
      // Job 43's pre-create count is stale: it hides the VM job 42 just created, so both jobs
      // believe the deployment is under the limit and both create.
      if (calls === 3) return [];
      return realList(input);
    };
    const { deps } = setup({ agent37, settings: { maxVms: 1 } });

    const first = await handleQueued(deps, queuedEvent);
    expect(first).toEqual({
      kind: 'started',
      vmName: 'runbox-42',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });

    const second = await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 43, labels: ['runbox'] },
    });
    expect(second).toEqual({ kind: 'deferred', reason: 'max-vms' });
    expect(agent37.created).toHaveLength(2);
    expect((await realList({ prefix: 'runbox-' })).map((vm) => vm.name)).toEqual(['runbox-42']);
  });

  test('defers on Agent37 quota without healing the template', async () => {
    const agent37 = fakeAgent37();
    agent37.createVm = async () => {
      throw new Agent37Error(
        'agent37 create runbox-42 -> 409 instance_limit_reached',
        409,
        'instance_limit_reached',
      );
    };
    const { deps, ensureCalls } = setup({ agent37 });

    expect(await handleQueued(deps, queuedEvent)).toEqual({
      kind: 'deferred',
      reason: 'agent37-quota',
    });
    expect(ensureCalls).toHaveLength(0);
    expect(agent37.created).toHaveLength(0);
  });

  test('defers on Agent37 no_capacity without healing the template', async () => {
    const agent37 = fakeAgent37();
    agent37.createVm = async () => {
      throw new Agent37Error('agent37 create runbox-42 -> 503 no_capacity', 503, 'no_capacity');
    };
    const { deps, ensureCalls } = setup({ agent37 });

    expect(await handleQueued(deps, queuedEvent)).toEqual({
      kind: 'deferred',
      reason: 'agent37-capacity',
    });
    expect(ensureCalls).toHaveLength(0);
  });

  test('ignores VMs whose name does not start with runbox- when counting', async () => {
    const agent37 = fakeAgent37();
    await agent37.createVm({
      name: 'atlas-keep',
      spec: { cpu: 4, mem: 8, disk: 30 },
      type: 'vm',
      env: {},
      metadata: {},
      idempotencyKey: 'atlas-keep',
    });
    const { deps } = setup({ agent37, settings: { maxVms: 1 } });
    expect((await handleQueued(deps, queuedEvent)).kind).toBe('started');
  });

  test("does not count another deployment's VM toward the max-vms limit", async () => {
    const agent37 = fakeAgent37();
    await agent37.createVm({
      name: 'runbox-999',
      spec: { cpu: 4, mem: 8, disk: 30 },
      type: 'vm',
      env: {},
      metadata: { app_id: '456' },
      idempotencyKey: 'runbox-999',
    });
    const { deps } = setup({ agent37, settings: { maxVms: 1 } });
    expect((await handleQueued(deps, queuedEvent)).kind).toBe('started');
  });

  test('passes the job labels to the JIT config so GitHub routes the job', async () => {
    const { jitCalls, deps } = setup();
    await handleQueued(deps, queuedEvent);
    expect(jitCalls).toEqual([{ name: 'runbox-42', labels: ['self-hosted', 'runbox'] }]);
  });
});

const poolVm = (overrides: Partial<Agent37Vm> = {}): Agent37Vm => ({
  id: 'vm-pool-1',
  name: 'runbox-pool-1',
  status: 'stopped',
  createdAt: 0,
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

describe('handleQueued pool claim', () => {
  test('claims a stopped pool VM of the current image instead of a cold create', async () => {
    const agent37 = fakeAgent37([poolVm()]);
    const { deps, jitCalls } = setup({ agent37, settings: { image: 'img' } });
    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({
      kind: 'started',
      vmName: 'runbox-pool-1',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
    expect(agent37.created).toHaveLength(0);
    expect(agent37.started).toEqual(['vm-pool-1']);
    expect(jitCalls).toEqual([{ name: 'runbox-pool-1', labels: ['self-hosted', 'runbox'] }]);
    expect(agent37.metadataUpdates[0]?.metadata).toMatchObject({
      state: 'claimed',
      job_id: '42',
      label: 'runbox',
    });
  });

  test('ignores a pool VM built from another image and cold-creates', async () => {
    const agent37 = fakeAgent37([
      poolVm({
        metadata: {
          runbox: '1',
          app_id: '123',
          pool: '1',
          label: 'runbox',
          image: 'old-image',
          state: 'stopped',
        },
      }),
    ]);
    const { deps } = setup({ agent37, settings: { image: 'img' } });
    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({
      kind: 'started',
      vmName: 'runbox-42',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
    expect(agent37.created[0]?.name).toBe('runbox-42');
    expect(agent37.started).toHaveLength(0);
  });

  test('ignores a stopped pool VM for a different shape', async () => {
    const agent37 = fakeAgent37([
      poolVm({
        metadata: {
          runbox: '1',
          app_id: '123',
          pool: '1',
          label: 'runbox/cpu=8/mem=16/disk=60',
          image: 'img',
          state: 'stopped',
        },
      }),
    ]);
    const { deps } = setup({ agent37, settings: { image: 'img' } });
    expect((await handleQueued(deps, queuedEvent)).kind).toBe('started');
    expect(agent37.created).toHaveLength(1);
  });

  test('a replayed queued for a job already claimed onto a pool VM starts nothing', async () => {
    const agent37 = fakeAgent37([
      poolVm({
        status: 'running',
        metadata: {
          runbox: '1',
          app_id: '123',
          pool: '1',
          label: 'runbox',
          image: 'img',
          state: 'claimed',
          job_id: '42',
        },
      }),
    ]);
    const { deps } = setup({ agent37, settings: { image: 'img' } });
    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({ kind: 'already-started', vmName: 'runbox-pool-1' });
    expect(agent37.created).toHaveLength(0);
  });

  const slowClock = () => {
    let clock = 0;
    const now = () => clock;
    const sleep = async (ms: number) => {
      clock += ms;
    };
    return { now, sleep };
  };

  const dockerAnswers = (agent37: FakeAgent37, slowIds: Set<string>) => {
    agent37.exec = async (id, command) => {
      if (command.startsWith('docker info')) {
        return { exitCode: slowIds.has(id) ? 1 : 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: 'RUNBOX_RUNNER_STARTED', stderr: '' };
    };
  };

  const poolVmAt = (id: string, name: string): Agent37Vm => poolVm({ id, name, createdAt: 0 });

  test('recycles a pool VM too slow to answer docker and claims the next one', async () => {
    const agent37 = fakeAgent37([
      poolVmAt('vm-slow', 'runbox-pool-slow'),
      poolVmAt('vm-fast', 'runbox-pool-fast'),
    ]);
    dockerAnswers(agent37, new Set(['vm-slow']));
    const { now, sleep } = slowClock();
    const { deps } = setup({ agent37, settings: { image: 'img' }, now, sleep });

    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({
      kind: 'started',
      vmName: 'runbox-pool-fast',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
    expect(agent37.created).toHaveLength(0);
    expect(agent37.started).toEqual(['vm-slow', 'vm-fast']);
    expect((await agent37.listVms({ prefix: 'runbox-' })).map((vm) => vm.name)).toEqual([
      'runbox-pool-fast',
    ]);
  });

  test('after two slow claims it cold-creates and leaves both slow VMs deleted', async () => {
    const agent37 = fakeAgent37([
      poolVmAt('vm-slow-a', 'runbox-pool-a'),
      poolVmAt('vm-slow-b', 'runbox-pool-b'),
    ]);
    dockerAnswers(agent37, new Set(['vm-slow-a', 'vm-slow-b']));
    const { now, sleep } = slowClock();
    const { deps } = setup({ agent37, settings: { image: 'img' }, now, sleep });

    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({
      kind: 'started',
      vmName: 'runbox-42',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
    expect(agent37.created[0]?.name).toBe('runbox-42');
    expect((await agent37.listVms({ prefix: 'runbox-' })).map((vm) => vm.name)).toEqual([
      'runbox-42',
    ]);
  });
});

describe('handleCompleted', () => {
  test('deletes the VM that ran the job and records minutes', async () => {
    const { agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);
    const result = await handleCompleted(deps, {
      runnerName: 'runbox-42',
      job: {
        startedAt: '2026-12-09T10:00:00Z',
        completedAt: '2026-12-09T10:04:30Z',
      },
    });

    expect(result).toEqual({ kind: 'deleted', vmName: 'runbox-42', minutes: 5 });
    expect(await agent37.listVms({ prefix: 'runbox-' })).toHaveLength(0);
  });

  test('deletes the VM named by runner_name, not the one the job id implies', async () => {
    const { agent37, deps } = setup();
    // Jobs 42 and 43 each created their own VM; job 42 ran on the VM created for job 43.
    await handleQueued(deps, queuedEvent);
    await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 43, labels: ['self-hosted', 'runbox'] },
    });

    const result = await handleCompleted(deps, {
      runnerName: 'runbox-43',
      job: { startedAt: null, completedAt: null },
    });

    expect(result).toEqual({ kind: 'deleted', vmName: 'runbox-43', minutes: 0 });
    expect((await agent37.listVms({ prefix: 'runbox-' })).map((vm) => vm.name)).toEqual([
      'runbox-42',
    ]);
  });

  test('deletes nothing when runner_name is empty (job cancelled before a runner)', async () => {
    const { agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);
    const result = await handleCompleted(deps, {
      runnerName: null,
      job: { startedAt: null, completedAt: null },
    });

    expect(result).toEqual({ kind: 'skipped', reason: 'no-runbox-runner' });
    expect(await agent37.listVms({ prefix: 'runbox-' })).toHaveLength(1);
  });

  test('ignores a runner that is not a runbox VM', async () => {
    const { deps } = setup();
    const result = await handleCompleted(deps, {
      runnerName: 'other-runner',
      job: { startedAt: null, completedAt: null },
    });
    expect(result).toEqual({ kind: 'skipped', reason: 'no-runbox-runner' });
  });

  test('succeeds when the VM is already gone', async () => {
    const { deps } = setup();
    const result = await handleCompleted(deps, {
      runnerName: 'runbox-99',
      job: { startedAt: null, completedAt: null },
    });
    expect(result).toEqual({ kind: 'deleted', vmName: 'runbox-99', minutes: 0 });
  });

  test("does not delete another deployment's VM", async () => {
    const agent37 = fakeAgent37();
    await agent37.createVm({
      name: 'runbox-42',
      spec: { cpu: 4, mem: 8, disk: 30 },
      type: 'vm',
      env: {},
      metadata: { app_id: '456' },
      idempotencyKey: 'runbox-42',
    });
    const { deps } = setup({ agent37 });
    await handleCompleted(deps, {
      runnerName: 'runbox-42',
      job: { startedAt: null, completedAt: null },
    });
    expect((await agent37.listVms({ prefix: 'runbox-' })).map((vm) => vm.name)).toEqual([
      'runbox-42',
    ]);
  });
});
