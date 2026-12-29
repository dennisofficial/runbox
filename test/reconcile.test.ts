import { describe, expect, test } from 'bun:test';
import type { Agent37Port, Agent37Vm } from '../src/agent37/client';
import { NO_REPO_LIMITS, parseRepoLimits } from '../src/core/repo-limit';
import type { GithubJob } from '../src/github/app';
import { fillFreedSlot } from '../src/service/adopt';
import type { ControllerSettings, QueuedResult } from '../src/service/on-workflow-job';
import {
  ADOPT_INTERVAL_MS,
  ADOPT_PASSES,
  createReconcile,
  FULL_SCAN_INTERVAL_MS,
  type FullScanState,
  type ReconcileDeps,
} from '../src/service/reconcile';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

type Runner = { id: number; name: string; busy: boolean };

const fakeAgent37 = (
  vms: Agent37Vm[],
): Agent37Port & {
  deleted: string[];
  created: Agent37Vm[];
} => {
  const deleted: string[] = [];
  const created: Agent37Vm[] = [];
  return {
    deleted,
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
  /** Runs on each wait between adopt passes, so a test can change the fleet in between. */
  onSleep?: (ms: number) => void;
  startResult?: (jobId: number) => Promise<QueuedResult>;
}) => {
  const fleet = options.vms ?? [];
  const agent37 = fakeAgent37(fleet);
  const deletedRunners: Array<{ repo: string; runnerId: number }> = [];
  const runnerCalls: string[] = [];
  const started: number[] = [];
  const startedNames: string[] = [];
  const startedHeads: Array<string | null> = [];
  const sleeps: number[] = [];
  let queuedCalls = 0;
  const queuedScans: Array<string[] | undefined> = [];
  let clock = NOW;
  const deps: ReconcileDeps = {
    github: {
      async listInstallations() {
        return options.installations ?? [7];
      },
      async listQueuedJobs(input) {
        queuedCalls += 1;
        queuedScans.push(input?.repos);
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
      repoLimits: NO_REPO_LIMITS,
      allowPublicRepos: false,
      appId: 123,
      perf: { mode: 'off' },
      ...options.settings,
    },
    async startQueued(installationId, job) {
      started.push(job.id);
      startedNames.push(job.vmName);
      startedHeads.push(job.headRepoFullName);
      if (options.startResult !== undefined) return options.startResult(job.id);
      // A started VM is live and booting on the next pass, as in Agent37.
      fleet.push({
        id: `vm-${job.vmName}`,
        name: job.vmName,
        status: 'running',
        createdAt: clock,
        metadata: {
          runbox: '1',
          job_id: String(job.id),
          repo: job.repo,
          installation_id: String(installationId),
          label: 'runbox',
          app_id: '123',
        },
      });
      return { kind: 'started', vmName: job.vmName, spec: { cpu: 4, mem: 8, disk: 30 } };
    },
    now: () => clock,
    async sleep(ms) {
      sleeps.push(ms);
      clock += ms;
      options.onSleep?.(ms);
    },
  };
  return {
    agent37,
    deletedRunners,
    runnerCalls,
    started,
    startedNames,
    startedHeads,
    sleeps,
    deps,
    advance: (ms: number) => {
      clock += ms;
    },
    queuedCalls: () => queuedCalls,
    queuedScans: () => queuedScans,
  };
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
  headRepoFullName: 'acme/widgets',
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
  test('hands the run list head repository to the start, so the fork check needs no lookup', async () => {
    const { startedHeads, deps } = setup({
      queued: [queuedJob({ id: 55, headRepoFullName: 'acme/widgets' })],
    });
    await createReconcile(deps)(NOW);

    expect(startedHeads).toEqual(['acme/widgets']);
  });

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
      vms: [
        vm({
          name: 'runbox-55',
          metadata: {
            runbox: '1',
            job_id: '55',
            repo: 'acme/widgets',
            installation_id: '7',
            label: 'runbox',
            app_id: '123',
          },
        }),
      ],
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

  test('starts a fresh, uniquely named VM for a job whose trigger VM another job took', async () => {
    // Job 56's trigger VM runbox-56 is busy running an older job, so job 56 is still queued with
    // no VM of its own. Reconcile must start exactly one VM for it, under a suffixed name so it
    // never collides with the busy runbox-56.
    const { started, startedNames, deps } = setup({
      vms: [
        vm({
          id: 'vm-56',
          name: 'runbox-56',
          metadata: {
            runbox: '1',
            job_id: '56',
            repo: 'acme/widgets',
            installation_id: '7',
            label: 'runbox',
            app_id: '123',
          },
        }),
      ],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-56', busy: true }] },
      queued: [queuedJob({ id: 56 })],
    });
    const summary = await createReconcile(deps)(NOW);

    expect(started).toEqual([56]);
    expect(startedNames).toHaveLength(1);
    expect(startedNames[0]).toMatch(/^runbox-56-.+$/);
    expect(summary.started).toBe(1);
  });

  test('a booting trigger VM still covers its queued job', async () => {
    const { started, deps } = setup({
      vms: [
        vm({
          id: 'vm-56',
          name: 'runbox-56',
          metadata: {
            runbox: '1',
            job_id: '56',
            repo: 'acme/widgets',
            installation_id: '7',
            label: 'runbox',
            app_id: '123',
          },
        }),
      ],
      // No runner registered yet, but the VM is young, so it is still booting: it covers job 56.
      runners: { 'acme/widgets': [] },
      queued: [queuedJob({ id: 56 })],
    });
    const summary = await createReconcile(deps)(NOW);

    expect(started).toEqual([]);
    expect(summary.started).toBe(0);
  });

  test('starts exactly the deficit across several queued jobs', async () => {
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
      queued: [
        queuedJob({ id: 55, createdAt: NOW - 3 * MINUTE }),
        queuedJob({ id: 56, createdAt: NOW - 2 * MINUTE }),
        queuedJob({ id: 57, createdAt: NOW - 1 * MINUTE }),
        queuedJob({ id: 58, createdAt: NOW }),
      ],
    });
    const summary = await createReconcile(deps)(NOW);

    // One available VM covers one of four queued jobs; the three oldest get a VM.
    expect(started).toEqual([55, 56, 57]);
    expect(summary.started).toBe(3);
  });

  test('a booting VM for another job does not cover a queued job', async () => {
    // A's VM never registered a runner; B is queued. A's phantom must not hide B's need.
    const jobA = 149381206878;
    const jobB = 149381991241;
    const { started, deps } = setup({
      vms: [
        vm({
          id: `vm-${jobA}`,
          name: `runbox-${jobA}`,
          createdAt: NOW - 2 * MINUTE,
          metadata: {
            runbox: '1',
            job_id: String(jobA),
            repo: 'acme/widgets',
            installation_id: '7',
            label: 'runbox',
            app_id: '123',
          },
        }),
      ],
      runners: { 'acme/widgets': [] },
      queued: [queuedJob({ id: jobB })],
    });
    const summary = await createReconcile(deps)(NOW);

    expect(started).toEqual([jobB]);
    expect(summary.started).toBe(1);
  });

  test('does not double-start a job whose displaced VM is already booting', async () => {
    // Job B's adopted VM runbox-B-<suffix> is booting; it covers B, so reconcile starts nothing.
    const jobB = 149381991241;
    const { started, deps } = setup({
      vms: [
        vm({
          id: `vm-${jobB}-displaced`,
          name: `runbox-${jobB}-deadbeef`,
          createdAt: NOW - 2 * MINUTE,
          metadata: {
            runbox: '1',
            job_id: String(jobB),
            repo: 'acme/widgets',
            installation_id: '7',
            label: 'runbox',
            app_id: '123',
          },
        }),
      ],
      runners: { 'acme/widgets': [] },
      queued: [queuedJob({ id: jobB })],
    });
    const summary = await createReconcile(deps)(NOW);

    expect(started).toEqual([]);
    expect(summary.started).toBe(0);
  });
});

describe('reconcile adopt within the free slots', () => {
  const busyVm = (jobId: number): Agent37Vm =>
    vm({
      id: `vm-${jobId}`,
      name: `runbox-${jobId}`,
      metadata: {
        runbox: '1',
        job_id: String(jobId),
        repo: 'acme/widgets',
        installation_id: '7',
        label: 'runbox',
        app_id: '123',
      },
    });

  test('starts no more jobs than the free slots, oldest first', async () => {
    const { started, deps } = setup({
      vms: [busyVm(90)],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-90', busy: true }] },
      queued: [
        queuedJob({ id: 56, createdAt: NOW }),
        queuedJob({ id: 55, createdAt: NOW - MINUTE }),
      ],
      settings: { maxVms: 2 },
    });
    await createReconcile(deps)(NOW);
    expect(started).toEqual([55]);
  });

  test('counts the live VMs of a repo against its own limit', async () => {
    const { started, deps } = setup({
      vms: [busyVm(90)],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-90', busy: true }] },
      queued: [
        queuedJob({ id: 55, createdAt: NOW - MINUTE }),
        queuedJob({ id: 56, createdAt: NOW, repo: 'other' }),
      ],
      settings: { repoLimits: parseRepoLimits('1') },
    });
    await createReconcile(deps)(NOW);
    expect(started).toEqual([56]);
  });

  test('adopts again within the minute while a job waits for a slot', async () => {
    const vms = [busyVm(90)];
    const { started, sleeps, deps } = setup({
      vms,
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-90', busy: true }] },
      queued: [queuedJob({ id: 55 })],
      settings: { maxVms: 1 },
      // The busy VM's job finishes during the first wait and its VM is deleted.
      onSleep: () => {
        vms.splice(0, vms.length);
      },
    });
    const summary = await createReconcile(deps)(NOW);

    expect(sleeps).toEqual([ADOPT_INTERVAL_MS]);
    expect(started).toEqual([55]);
    expect(summary.started).toBe(1);
  });

  test('repeats while a job waits for a slot, at most the pass limit within one run', async () => {
    const { started, sleeps, deps } = setup({
      vms: [busyVm(90)],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-90', busy: true }] },
      queued: [queuedJob({ id: 55 })],
      settings: { maxVms: 1 },
    });
    const summary = await createReconcile(deps)(NOW);

    expect(started).toEqual([]);
    expect(summary.passes).toBe(ADOPT_PASSES);
    expect(sleeps).toHaveLength(ADOPT_PASSES - 1);
  });

  test('reads the queued jobs once for the whole run, not once per adopt pass', async () => {
    const { deps, queuedCalls } = setup({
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
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-90', busy: true }] },
      queued: [queuedJob({ id: 55 })],
      settings: { maxVms: 1 },
    });
    const summary = await createReconcile(deps)(NOW);

    // Several passes, but the installation's queued jobs are read only once.
    expect(summary.passes).toBe(ADOPT_PASSES);
    expect(queuedCalls()).toBe(1);
  });

  test('leaves a capacity deferral to the next minute instead of repeating it', async () => {
    // Each start generates a JIT config first, so a retry would register another runner.
    const { started, sleeps, deps } = setup({
      queued: [queuedJob({ id: 55 })],
      startResult: async () => ({ kind: 'deferred', reason: 'agent37-capacity' }),
    });
    await createReconcile(deps)(NOW);

    expect(started).toEqual([55]);
    expect(sleeps).toEqual([]);
  });

  test('waits only the rest of the interval after a slow pass', async () => {
    const vms = [busyVm(90)];
    const { sleeps, deps, advance } = setup({
      vms,
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-90', busy: true }] },
      queued: [queuedJob({ id: 55 })],
      settings: { maxVms: 1 },
      onSleep: () => {
        vms.splice(0, vms.length);
      },
    });
    const slowList = deps.github.listQueuedJobs;
    deps.github.listQueuedJobs = async (input) => {
      advance(4_000);
      return slowList(input);
    };
    await createReconcile(deps)(NOW);
    expect(sleeps[0]).toBe(ADOPT_INTERVAL_MS - 4_000);
  });

  test('names an adopted VM the same in concurrent passes, so the second one collides', async () => {
    const first = setup({ queued: [queuedJob({ id: 55 })] });
    const second = setup({ queued: [queuedJob({ id: 55 })] });
    await Promise.all([createReconcile(first.deps)(NOW), createReconcile(second.deps)(NOW)]);
    expect(first.startedNames).toEqual(second.startedNames);
    expect(first.startedNames[0]).toMatch(/^runbox-55-t[a-z0-9]+$/);
  });

  test('reads the VMs after the queued jobs, so a VM made meanwhile covers its job', async () => {
    const vms: Agent37Vm[] = [];
    const { started, deps } = setup({ vms, queued: [queuedJob({ id: 55 })] });
    const listQueued = deps.github.listQueuedJobs;
    deps.github.listQueuedJobs = async (input) => {
      const jobs = await listQueued(input);
      // The queued webhook for job 55 creates its VM while the queue is being read.
      vms.push(
        vm({
          id: 'vm-55',
          name: 'runbox-55',
          createdAt: NOW,
          metadata: { ...vm().metadata, job_id: '55' },
        }),
      );
      return jobs;
    };
    await createReconcile(deps)(NOW);
    expect(started).toEqual([]);
  });

  test('does not wait for another pass when nothing waits', async () => {
    const { sleeps, deps } = setup({ queued: [queuedJob({ id: 55 })] });
    await createReconcile(deps)(NOW);
    expect(sleeps).toEqual([]);
  });

  test('starts adopted jobs in parallel', async () => {
    let inFlight = 0;
    let peak = 0;
    const { deps } = setup({
      queued: [queuedJob({ id: 55 }), queuedJob({ id: 56 }), queuedJob({ id: 57 })],
      startResult: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(5);
        inFlight -= 1;
        return { kind: 'started', vmName: 'x', spec: { cpu: 4, mem: 8, disk: 30 } };
      },
    });
    await createReconcile(deps)(NOW);
    expect(peak).toBe(3);
  });
});

describe('fillFreedSlot', () => {
  test('starts the oldest queued job that has no VM', async () => {
    const { started, deps } = setup({
      queued: [
        queuedJob({ id: 56, createdAt: NOW }),
        queuedJob({ id: 55, createdAt: NOW - MINUTE }),
      ],
      settings: { maxVms: 1 },
    });
    const result = await fillFreedSlot(deps, { installationId: 7, now: NOW });

    expect(started).toEqual([55]);
    expect(result).toEqual({ started: 1, waiting: 1, errors: [] });
  });

  test('starts nothing while every slot is taken', async () => {
    const { started, deps } = setup({
      vms: [vm()],
      runners: { 'acme/widgets': [{ id: 11, name: 'runbox-42', busy: true }] },
      queued: [queuedJob({ id: 55 })],
      settings: { maxVms: 1 },
    });
    await fillFreedSlot(deps, { installationId: 7, now: NOW });
    expect(started).toEqual([]);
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

describe('reconcile scan scope', () => {
  /** A full-scan clock seeded so the given last time is what the pass sees. */
  const fullScan = (last: number): FullScanState => {
    const map = new Map<number, number>([[7, last]]);
    return {
      last: (installationId) => map.get(installationId) ?? null,
      mark: (installationId, now) => void map.set(installationId, now),
    };
  };
  const activityOf = (repos: string[]) => ({ repos: () => repos });

  test('inside the interval, polls only the repos with a live VM', async () => {
    const { deps, queuedScans } = setup({
      vms: [vm()],
      runners: { 'acme/widgets': [] },
      queued: [queuedJob({ id: 55 })],
    });
    deps.fullScan = fullScan(NOW - MINUTE);
    deps.activity = activityOf([]);

    await createReconcile(deps)(NOW);

    expect(queuedScans()).toEqual([['acme/widgets']]);
  });

  test('polls nothing inside the interval when no repo is active', async () => {
    const { deps, queuedScans } = setup({ queued: [queuedJob({ id: 55 })] });
    deps.fullScan = fullScan(NOW - MINUTE);
    deps.activity = activityOf([]);

    const summary = await createReconcile(deps)(NOW);

    // The targeted scan has no repos, so readQueued reads nothing: no idle-repo fan-out.
    expect(queuedScans()).toEqual([]);
    expect(summary.started).toBe(0);
  });

  test('runs a full scan with no repo filter once the interval has elapsed', async () => {
    const { deps, queuedScans } = setup({ queued: [queuedJob({ id: 55 })] });
    deps.fullScan = fullScan(NOW - FULL_SCAN_INTERVAL_MS);
    deps.activity = activityOf([]);

    await createReconcile(deps)(NOW);

    expect(queuedScans()).toEqual([undefined]);
  });

  test('includes a repo with a recent webhook even when it has no VM', async () => {
    const { deps, queuedScans } = setup({ queued: [queuedJob({ id: 55 })] });
    deps.fullScan = fullScan(NOW - MINUTE);
    deps.activity = activityOf(['acme/api']);

    await createReconcile(deps)(NOW);

    expect(queuedScans()).toEqual([['acme/api']]);
  });

  test('reports the request count and last remaining quota in the summary', async () => {
    const { deps } = setup({ queued: [queuedJob({ id: 55 })] });
    deps.github.budget = () => ({ requests: 7, remaining: 4321 });
    deps.github.resetBudget = () => {};

    const summary = await createReconcile(deps)(NOW);

    expect(summary.requests).toBe(7);
    expect(summary.remainingRateLimit).toBe(4321);
  });
});
