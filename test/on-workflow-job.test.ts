import { describe, expect, test } from 'bun:test';
import { Agent37Error, type Agent37Port, type Agent37Vm } from '../src/agent37/client';
import { NO_REPO_LIMITS, parseRepoLimits } from '../src/core/repo-limit';
import {
  BOOTSTRAP_TIMEOUT_MS,
  type ControllerDeps,
  type ControllerSettings,
  handleCompleted,
  handleInProgress,
  handleQueued,
  jobIdFromVmName,
} from '../src/service/on-workflow-job';

type Created = {
  name: string;
  type: string;
  env: Record<string, string>;
  metadata: Record<string, string>;
};

type FakeAgent37 = Agent37Port & {
  created: Created[];
  execTimeouts: Array<number | undefined>;
};

const fakeAgent37 = (seed: Agent37Vm[] = []): FakeAgent37 => {
  const created: Created[] = [];
  const execTimeouts: Array<number | undefined> = [];
  const vms: Agent37Vm[] = [...seed];
  return {
    created,
    execTimeouts,
    async createVm({ name, type, env, metadata }) {
      created.push({ name, type, env, metadata });
      const vm = { id: `vm-${name}`, name, status: 'running', createdAt: 0, metadata };
      vms.push(vm);
      return vm;
    },
    async exec(_id, _command, options) {
      execTimeouts.push(options?.timeoutMs);
      return { exitCode: 0, stdout: 'RUNBOX_RUNNER_STARTED', stderr: '' };
    },
    async deleteVm(id) {
      const index = vms.findIndex((vm) => vm.id === id);
      if (index >= 0) vms.splice(index, 1);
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
  } = {},
) => {
  const agent37 = options.agent37 ?? fakeAgent37();
  const jitCalls: Array<{ name: string; labels: string[] }> = [];
  const settings: ControllerSettings = {
    maxVms: 10,
    repoLimits: NO_REPO_LIMITS,
    allowPublicRepos: false,
    appId: 123,
    perf: { mode: 'off' },
    ...options.settings,
  };
  const ensureCalls: string[] = [];
  const deletedRunners: Array<{ repo: string; name: string }> = [];
  const deps: ControllerDeps = {
    github: {
      async generateJitConfig(input) {
        jitCalls.push({ name: input.name, labels: input.labels });
        return 'JIT-CONFIG';
      },
      async isForkRun() {
        return options.forkRun ?? false;
      },
      async getJob({ jobId }) {
        return { id: jobId, status: 'queued', labels: ['self-hosted', 'runbox'], runId: 777 };
      },
      async deleteRunnerByName({ owner, repo, name }) {
        deletedRunners.push({ repo: `${owner}/${repo}`, name });
      },
    },
    agent37,
    settings,
    bootstrapScript: '#!/usr/bin/env bash\necho hi\n',
    ensureTemplate: async () => {
      ensureCalls.push('ensure');
    },
    now: options.now ?? (() => 1_000_000),
  };
  return { agent37, jitCalls, ensureCalls, deletedRunners, deps };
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

  test('runs the bootstrap with a deadline, so a stuck VM cannot hang the webhook', async () => {
    const { agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);

    expect(agent37.execTimeouts).toEqual([BOOTSTRAP_TIMEOUT_MS]);
  });

  test('sets instance metadata so reconcile can map the VM to its runner', async () => {
    const { agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);
    expect(agent37.created[0]?.metadata).toEqual({
      runbox: '1',
      service: 'runbox',
      job_id: '42',
      repo: 'acme/widgets',
      installation_id: '7',
      label: 'runbox',
      app_id: '123',
      vm_type: 'vm',
    });
  });

  test('marks the VM with its owning service on the shared Agent37 account', async () => {
    const { agent37, deps } = setup();
    await handleQueued(deps, queuedEvent);
    expect(agent37.created[0]?.metadata.service).toBe('runbox');
  });

  test('records the performance type in metadata, env and the create call', async () => {
    const { agent37, deps } = setup({ settings: { perf: { mode: 'always' } } });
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

  test('uses a caller-supplied VM name but keeps the job id in metadata', async () => {
    const { agent37, deps } = setup();
    const result = await handleQueued(deps, queuedEvent, { vmName: 'runbox-42-ab12cd34' });

    expect(result).toEqual({
      kind: 'started',
      vmName: 'runbox-42-ab12cd34',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
    expect(agent37.created[0]?.name).toBe('runbox-42-ab12cd34');
    expect(agent37.created[0]?.metadata.job_id).toBe('42');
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

  test('defers a job over the limit of its repo and still starts one of another repo', async () => {
    const { agent37, jitCalls, deps } = setup({
      settings: { repoLimits: parseRepoLimits('acme/widgets=1') },
    });
    await handleQueued(deps, queuedEvent);
    const sameRepo = await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 43, labels: ['runbox'] },
    });
    const otherRepo = await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 44, labels: ['runbox'] },
      repo: 'acme/other',
    });
    expect(sameRepo).toEqual({ kind: 'deferred', reason: 'repo-max-vms' });
    expect(otherRepo.kind).toBe('started');
    expect(agent37.created).toHaveLength(2);
    expect(jitCalls.map((call) => call.name)).toEqual(['runbox-42', 'runbox-44']);
  });

  test('a create that races past the limit of its repo deletes itself and its runner', async () => {
    const agent37 = fakeAgent37();
    const realList = agent37.listVms.bind(agent37);
    let calls = 0;
    agent37.listVms = async (input) => {
      calls += 1;
      if (calls === 3) return [];
      return realList(input);
    };
    const { deps, deletedRunners } = setup({
      agent37,
      settings: { repoLimits: parseRepoLimits('1') },
    });
    await handleQueued(deps, queuedEvent);
    const second = await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 43, labels: ['runbox'] },
    });
    expect(second).toEqual({ kind: 'deferred', reason: 'repo-max-vms' });
    expect(deletedRunners).toEqual([{ repo: 'acme/widgets', name: 'runbox-43' }]);
    expect((await realList({ prefix: 'runbox-' })).map((vm) => vm.name)).toEqual(['runbox-42']);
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

  test('deletes the leaked JIT runner when a create races past the max-vms limit', async () => {
    const agent37 = fakeAgent37();
    const realList = agent37.listVms.bind(agent37);
    let calls = 0;
    agent37.listVms = async (input) => {
      calls += 1;
      if (calls === 3) return [];
      return realList(input);
    };
    const { deps, deletedRunners } = setup({ agent37, settings: { maxVms: 1 } });

    await handleQueued(deps, queuedEvent);
    const second = await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 43, labels: ['runbox'] },
    });
    expect(second).toEqual({ kind: 'deferred', reason: 'max-vms' });
    // Job 43's JIT runner was registered before the VM was deleted; its registration must go too.
    expect(deletedRunners).toContainEqual({ repo: 'acme/widgets', name: 'runbox-43' });
  });

  test('deletes the leaked JIT runner when Agent37 capacity defers the job', async () => {
    const agent37 = fakeAgent37();
    agent37.createVm = async () => {
      throw new Agent37Error('agent37 create runbox-42 -> 503 no_capacity', 503, 'no_capacity');
    };
    const { deps, deletedRunners } = setup({ agent37 });

    expect(await handleQueued(deps, queuedEvent)).toEqual({
      kind: 'deferred',
      reason: 'agent37-capacity',
    });
    expect(deletedRunners).toEqual([{ repo: 'acme/widgets', name: 'runbox-42' }]);
  });

  test('deletes the leaked JIT runner when the bootstrap fails', async () => {
    const agent37 = fakeAgent37();
    agent37.exec = async () => ({ exitCode: 1, stdout: '', stderr: 'boom' });
    const { deps, deletedRunners } = setup({ agent37 });

    await expect(handleQueued(deps, queuedEvent)).rejects.toThrow('bootstrap failed');
    expect(deletedRunners).toEqual([{ repo: 'acme/widgets', name: 'runbox-42' }]);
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

  test('skips a job whose labels are not runbox before any GitHub or Agent37 call', async () => {
    const { agent37, deps } = setup();
    let forkCalls = 0;
    let listCalls = 0;
    deps.github.isForkRun = async () => {
      forkCalls += 1;
      return false;
    };
    const realList = agent37.listVms.bind(agent37);
    agent37.listVms = async (input) => {
      listCalls += 1;
      return realList(input);
    };

    const result = await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 42, labels: ['ubuntu-latest'] },
    });

    expect(result).toEqual({ kind: 'skipped', reason: 'no-label' });
    expect(forkCalls).toBe(0);
    expect(listCalls).toBe(0);
    expect(agent37.created).toHaveLength(0);
  });

  test('defers a job whose fork status cannot be decided, instead of failing the webhook', async () => {
    const { agent37, deps } = setup();
    deps.github.isForkRun = async () => null;

    const result = await handleQueued(deps, queuedEvent);

    expect(result).toEqual({ kind: 'deferred', reason: 'fork-check' });
    expect(agent37.created).toHaveLength(0);
  });

  test('lists VMs before create and once more for the limit, and generates the JIT config before creating the VM', async () => {
    const { agent37, deps } = setup();
    const order: string[] = [];
    const realJit = deps.github.generateJitConfig.bind(deps.github);
    deps.github.generateJitConfig = async (input) => {
      order.push('jit');
      return realJit(input);
    };
    const realCreate = agent37.createVm.bind(agent37);
    agent37.createVm = async (input) => {
      order.push('create');
      return realCreate(input);
    };
    let listCalls = 0;
    const realList = agent37.listVms.bind(agent37);
    agent37.listVms = async (input) => {
      listCalls += 1;
      return realList(input);
    };

    await handleQueued(deps, queuedEvent);

    expect(listCalls).toBe(2);
    expect(order).toEqual(['jit', 'create']);
  });

  test('checks the VM list and the fork status in the same pass', async () => {
    const { agent37, deps } = setup();
    let forkCalls = 0;
    deps.github.isForkRun = async () => {
      forkCalls += 1;
      return false;
    };
    const seen: { forkDuringFirstList: boolean | null } = { forkDuringFirstList: null };
    const realList = agent37.listVms.bind(agent37);
    agent37.listVms = async (input) => {
      if (seen.forkDuringFirstList === null) {
        await Promise.resolve();
        seen.forkDuringFirstList = forkCalls > 0;
      }
      return realList(input);
    };

    await handleQueued(deps, queuedEvent);

    expect(seen.forkDuringFirstList).toBe(true);
    expect(forkCalls).toBe(1);
  });
});

describe('handleInProgress', () => {
  const displacedEvent = {
    installationId: 7,
    jobId: 100,
    runnerName: 'runbox-99',
    repo: 'acme/widgets',
    repoIsPublic: false,
  };

  test('re-queues a still-queued displaced job on a distinct VM', async () => {
    // Job 99's own VM is real but now running job 100, so its runner name is taken.
    const agent37 = fakeAgent37([
      {
        id: 'vm-runbox-99',
        name: 'runbox-99',
        status: 'running',
        createdAt: 0,
        metadata: { app_id: '123' },
      },
    ]);
    const { deps } = setup({ agent37 });

    const result = await handleInProgress(deps, displacedEvent);

    expect(result).toEqual({
      kind: 'requeued',
      result: {
        kind: 'started',
        vmName: 'runbox-99-displaced',
        spec: { cpu: 4, mem: 8, disk: 30 },
      },
    });
    expect(agent37.created.map((vm) => vm.name)).toEqual(['runbox-99-displaced']);
  });

  test('is idempotent: a retried webhook does not create a second VM', async () => {
    const { agent37, deps } = setup();
    await handleInProgress(deps, displacedEvent);
    const second = await handleInProgress(deps, displacedEvent);

    expect(second).toEqual({
      kind: 'requeued',
      result: { kind: 'already-started', vmName: 'runbox-99-displaced' },
    });
    expect(agent37.created).toHaveLength(1);
  });

  test('does nothing when the runner name matches the running job', async () => {
    const { agent37, deps } = setup();
    const result = await handleInProgress(deps, { ...displacedEvent, runnerName: 'runbox-100' });
    expect(result).toEqual({ kind: 'ignored', reason: 'runner-matches-job' });
    expect(agent37.created).toHaveLength(0);
  });

  test('does nothing when the displaced job already started or finished', async () => {
    const { agent37, deps } = setup();
    deps.github.getJob = async ({ jobId }) => ({
      id: jobId,
      status: 'in_progress',
      labels: ['self-hosted', 'runbox'],
      runId: 777,
    });
    const result = await handleInProgress(deps, displacedEvent);
    expect(result).toEqual({ kind: 'ignored', reason: 'displaced-job-not-queued' });
    expect(agent37.created).toHaveLength(0);
  });

  test('ignores a runner that is not a runbox VM or is not a job id', async () => {
    const { deps } = setup();
    expect(await handleInProgress(deps, { ...displacedEvent, runnerName: 'other' })).toEqual({
      kind: 'ignored',
      reason: 'no-runbox-runner',
    });
    expect(await handleInProgress(deps, { ...displacedEvent, runnerName: 'runbox-abc' })).toEqual({
      kind: 'ignored',
      reason: 'unparsable-runner',
    });
  });

  test('leaves a job whose displaced VM name is already running to reconcile', async () => {
    // Runner `runbox-99-displaced` (job 99's displaced VM) is now running job 100, so job 99 is
    // queued again but its displaced VM name is taken: defer it to reconcile, start nothing.
    const { agent37, deps } = setup();
    const result = await handleInProgress(deps, {
      ...displacedEvent,
      jobId: 100,
      runnerName: 'runbox-99-displaced',
    });

    expect(result).toEqual({ kind: 'ignored', reason: 'displaced-vm-taken' });
    expect(agent37.created).toHaveLength(0);
  });
});

describe('jobIdFromVmName', () => {
  test('parses the base name, a random suffix, and the displaced suffix', () => {
    expect(jobIdFromVmName('runbox-42')).toBe(42);
    expect(jobIdFromVmName('runbox-42-ab12cd34')).toBe(42);
    expect(jobIdFromVmName('runbox-42-displaced')).toBe(42);
  });

  test('is null for anything that is not a runbox VM with a numeric job id', () => {
    expect(jobIdFromVmName('atlas-1')).toBeNull();
    expect(jobIdFromVmName('runbox-')).toBeNull();
    expect(jobIdFromVmName('runbox-abc')).toBeNull();
    expect(jobIdFromVmName('runbox-1-displaced-2')).toBeNull();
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

    expect(result).toEqual({ kind: 'deleted', vmName: 'runbox-42', minutes: 5, atLimit: false });
    expect(await agent37.listVms({ prefix: 'runbox-' })).toHaveLength(0);
  });

  test('deletes the runner registration of the finished job', async () => {
    const { deps, deletedRunners } = setup();
    await handleQueued(deps, queuedEvent);
    await handleCompleted(deps, {
      installationId: 7,
      repo: 'acme/widgets',
      runnerName: 'runbox-42',
      job: { startedAt: null, completedAt: null },
    });

    expect(deletedRunners).toEqual([{ repo: 'acme/widgets', name: 'runbox-42' }]);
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

    expect(result).toEqual({ kind: 'deleted', vmName: 'runbox-43', minutes: 0, atLimit: false });
    expect((await agent37.listVms({ prefix: 'runbox-' })).map((vm) => vm.name)).toEqual([
      'runbox-42',
    ]);
  });

  test('deletes a VM that reconcile adopted under a suffixed name', async () => {
    const agent37 = fakeAgent37();
    // An adopted VM is named runbox-<job id>-<suffix>; the runner name carries the same suffix.
    await agent37.createVm({
      name: 'runbox-42-ab12cd34',
      spec: { cpu: 4, mem: 8, disk: 30 },
      type: 'vm',
      env: {},
      metadata: { app_id: '123' },
      idempotencyKey: 'runbox-42-ab12cd34',
    });
    const { deps } = setup({ agent37 });

    const result = await handleCompleted(deps, {
      runnerName: 'runbox-42-ab12cd34',
      job: { startedAt: null, completedAt: null },
    });

    expect(result).toEqual({
      kind: 'deleted',
      vmName: 'runbox-42-ab12cd34',
      minutes: 0,
      atLimit: false,
    });
    expect(await agent37.listVms({ prefix: 'runbox-' })).toHaveLength(0);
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
    expect(result).toEqual({ kind: 'deleted', vmName: 'runbox-99', minutes: 0, atLimit: false });
  });

  test('reports a freed slot when the repo was at its own limit', async () => {
    const { deps } = setup({ settings: { repoLimits: parseRepoLimits('1') } });
    await handleQueued(deps, queuedEvent);
    const result = await handleCompleted(deps, {
      runnerName: 'runbox-42',
      job: { startedAt: null, completedAt: null },
    });
    expect(result).toEqual({ kind: 'deleted', vmName: 'runbox-42', minutes: 0, atLimit: true });
  });

  test('reports a freed slot when the live VMs were at the max-VMs limit', async () => {
    const { deps } = setup({ settings: { maxVms: 2 } });
    await handleQueued(deps, queuedEvent);
    await handleQueued(deps, {
      ...queuedEvent,
      job: { id: 43, labels: ['self-hosted', 'runbox'] },
    });

    const result = await handleCompleted(deps, {
      runnerName: 'runbox-43',
      job: { startedAt: null, completedAt: null },
    });

    expect(result).toEqual({ kind: 'deleted', vmName: 'runbox-43', minutes: 0, atLimit: true });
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
