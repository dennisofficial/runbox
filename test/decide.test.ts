import { describe, expect, test } from 'bun:test';
import {
  decideAdopt,
  decideQueued,
  decideReap,
  isForkRun,
  planAdopt,
  type QueuedMatch,
  type RunnerState,
  runnerStateFor,
  type Vm,
  type VmRunner,
  type VmSupply,
} from '../src/core/decide';

const base = {
  job: { id: 1, labels: ['self-hosted', 'runbox'] },
  maxVms: 10,
  allowPublicRepos: false,
  runningVmCount: 0,
  repoMaxVms: Number.POSITIVE_INFINITY,
  repoRunningVmCount: 0,
  repoIsPublic: false,
  runFromFork: false,
};

describe('decideQueued', () => {
  test('skips a job whose repo is at its own limit while the deployment has room', () => {
    expect(decideQueued({ ...base, repoMaxVms: 2, repoRunningVmCount: 2 })).toEqual({
      kind: 'skip',
      reason: 'repo-max-vms',
    });
    expect(decideQueued({ ...base, repoMaxVms: 2, repoRunningVmCount: 1 }).kind).toBe('start');
  });

  test('starts a private repo job with a runbox label', () => {
    expect(decideQueued(base)).toEqual({ kind: 'start', spec: { cpu: 4, mem: 8, disk: 30 } });
  });

  test('passes the parsed spec through', () => {
    expect(
      decideQueued({ ...base, job: { id: 1, labels: ['runbox/cpu=8/mem=64/disk=100'] } }),
    ).toEqual({ kind: 'start', spec: { cpu: 8, mem: 64, disk: 100 } });
  });

  test('skip no-label', () => {
    expect(decideQueued({ ...base, job: { id: 1, labels: ['ubuntu-latest'] } })).toEqual({
      kind: 'skip',
      reason: 'no-label',
    });
    expect(decideQueued({ ...base, job: { id: 1, labels: ['runbox/cpu=99'] } })).toEqual({
      kind: 'skip',
      reason: 'no-label',
    });
  });

  test('skip public-repo-blocked unless public repos are allowed', () => {
    expect(decideQueued({ ...base, repoIsPublic: true })).toEqual({
      kind: 'skip',
      reason: 'public-repo-blocked',
    });
    expect(decideQueued({ ...base, repoIsPublic: true, allowPublicRepos: true })).toEqual({
      kind: 'start',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
  });

  test('skip max-vms at the limit', () => {
    expect(decideQueued({ ...base, runningVmCount: 10 })).toEqual({
      kind: 'skip',
      reason: 'max-vms',
    });
    expect(decideQueued({ ...base, runningVmCount: 9 })).toEqual({
      kind: 'start',
      spec: { cpu: 4, mem: 8, disk: 30 },
    });
  });

  test('answers no-label before the public-repo and max-vms checks', () => {
    expect(
      decideQueued({
        ...base,
        job: { id: 1, labels: ['ubuntu-latest'] },
        repoIsPublic: true,
        runningVmCount: 99,
      }),
    ).toEqual({ kind: 'skip', reason: 'no-label' });
  });

  test('skips a run from a fork before any other check', () => {
    expect(
      decideQueued({
        ...base,
        runFromFork: true,
        repoIsPublic: true,
        runningVmCount: 99,
      }),
    ).toEqual({ kind: 'skip', reason: 'fork' });
  });
});

describe('isForkRun', () => {
  test('is not a fork when the head repository is the same repo', () => {
    expect(
      isForkRun({ headRepositoryFullName: 'acme/widgets', repoFullName: 'acme/widgets' }),
    ).toBe(false);
  });

  test('compares full names case-insensitively', () => {
    expect(
      isForkRun({ headRepositoryFullName: 'Acme/Widgets', repoFullName: 'acme/widgets' }),
    ).toBe(false);
  });

  test('is a fork when the head repository is a different repo', () => {
    expect(
      isForkRun({ headRepositoryFullName: 'stranger/widgets', repoFullName: 'acme/widgets' }),
    ).toBe(true);
  });

  test('treats a missing head repository as a fork', () => {
    expect(isForkRun({ headRepositoryFullName: null, repoFullName: 'acme/widgets' })).toBe(true);
  });
});

describe('decideReap', () => {
  const now = 1_800_000_000_000;
  const minute = 60_000;
  const vmEntry = (runner: RunnerState, overrides: Partial<Vm> = {}): VmRunner => ({
    vm: { id: 'vm-1', name: 'runbox-1', createdAt: now - 60_000, ...overrides },
    runner,
  });

  test('deletes a VM whose runner went idle past the grace window', () => {
    const entry = vmEntry({ kind: 'idle', runnerId: 5 }, { createdAt: now - 15 * minute - 1 });
    expect(decideReap({ vms: [entry], now })).toEqual([
      { vm: entry.vm, reason: 'idle', runnerId: 5 },
    ]);
  });

  test('keeps a VM whose idle runner is inside the grace window', () => {
    const entry = vmEntry({ kind: 'idle', runnerId: 5 }, { createdAt: now - 5 * minute });
    expect(decideReap({ vms: [entry], now })).toEqual([]);
  });

  test('never reaps a busy runner before the max lifetime', () => {
    const entry = vmEntry({ kind: 'busy', runnerId: 5 }, { createdAt: now - 5 * 60 * minute });
    expect(decideReap({ vms: [entry], now })).toEqual([]);
  });

  test('reaps a VM with no runner after the grace window', () => {
    const entry = vmEntry({ kind: 'absent' }, { createdAt: now - 10 * minute - 1 });
    expect(decideReap({ vms: [entry], now })).toEqual([
      { vm: entry.vm, reason: 'no-runner', runnerId: null },
    ]);
  });

  test('keeps a VM with no runner inside the grace window', () => {
    const entry = vmEntry({ kind: 'absent' }, { createdAt: now - 5 * minute });
    expect(decideReap({ vms: [entry], now })).toEqual([]);
  });

  test('deletes a VM older than six hours even while busy, with its runner', () => {
    const entry = vmEntry({ kind: 'busy', runnerId: 9 }, { createdAt: now - 6 * 60 * minute - 1 });
    expect(decideReap({ vms: [entry], now })).toEqual([
      { vm: entry.vm, reason: 'max-lifetime', runnerId: 9 },
    ]);
  });

  test('keeps an unknown-runner VM while young, reaps it past the lifetime with no runner', () => {
    const young = vmEntry({ kind: 'unknown' });
    expect(decideReap({ vms: [young], now })).toEqual([]);
    const old = vmEntry({ kind: 'unknown' }, { createdAt: now - 6 * 60 * minute - 1 });
    expect(decideReap({ vms: [old], now })).toEqual([
      { vm: old.vm, reason: 'max-lifetime', runnerId: null },
    ]);
  });

  test('handles several VMs in one pass', () => {
    const done = vmEntry(
      { kind: 'idle', runnerId: 1 },
      { id: 'vm-a', name: 'runbox-a', createdAt: now - 16 * minute },
    );
    const live = vmEntry({ kind: 'busy', runnerId: 2 }, { id: 'vm-b', name: 'runbox-b' });
    expect(decideReap({ vms: [done, live], now })).toEqual([
      { vm: done.vm, reason: 'idle', runnerId: 1 },
    ]);
  });
});

describe('runnerStateFor', () => {
  test('is unknown when the runner list could not be read', () => {
    expect(runnerStateFor({ vmName: 'runbox-1', runners: null })).toEqual({ kind: 'unknown' });
  });

  test('is absent when no runner has the VM name', () => {
    expect(runnerStateFor({ vmName: 'runbox-1', runners: new Map() })).toEqual({ kind: 'absent' });
  });

  test('reports idle and busy with the runner id', () => {
    const runners = new Map([
      ['runbox-1', { id: 11, busy: false }],
      ['runbox-2', { id: 12, busy: true }],
    ]);
    expect(runnerStateFor({ vmName: 'runbox-1', runners })).toEqual({ kind: 'idle', runnerId: 11 });
    expect(runnerStateFor({ vmName: 'runbox-2', runners })).toEqual({ kind: 'busy', runnerId: 12 });
  });
});

describe('decideAdopt', () => {
  const queued = (id: number, label = 'runbox', repo = 'acme/widgets'): QueuedMatch => ({
    id,
    repo,
    label,
  });
  const vm = (overrides: Partial<VmSupply> & { name: string }): VmSupply => ({
    repo: 'acme/widgets',
    label: 'runbox',
    available: true,
    jobId: null,
    booting: false,
    ...overrides,
  });
  const idleRunner = (name: string, overrides: Partial<VmSupply> = {}): VmSupply =>
    vm({ name, available: true, booting: false, ...overrides });
  const bootingVm = (jobId: number, overrides: Partial<VmSupply> = {}): VmSupply =>
    vm({ name: `runbox-${jobId}`, available: true, booting: true, jobId, ...overrides });

  test('starts every queued job when there is no supply', () => {
    expect(decideAdopt({ queued: [queued(1), queued(2)], supply: [] })).toEqual([1, 2]);
  });

  test('starts only the deficit below the idle supply', () => {
    expect(
      decideAdopt({
        queued: [queued(1), queued(2), queued(3)],
        supply: [idleRunner('runbox-90')],
      }),
    ).toEqual([1, 2]);
  });

  test('starts nothing when supply covers demand', () => {
    expect(
      decideAdopt({
        queued: [queued(1)],
        supply: [idleRunner('runbox-90')],
      }),
    ).toEqual([]);
  });

  test('does not start a job that already has its booting trigger VM', () => {
    // Job 1's booting VM (runbox-1) covers job 1; job 2 needs a VM.
    expect(
      decideAdopt({
        queued: [queued(1), queued(2)],
        supply: [bootingVm(1)],
      }),
    ).toEqual([2]);
  });

  test('a booting VM for job A does not cover queued job B', () => {
    // GitHub can hand A's JIT runner to B, so A's runner-less VM is not general supply.
    expect(
      decideAdopt({
        queued: [queued(2)],
        supply: [bootingVm(1)],
      }),
    ).toEqual([2]);
  });

  test('a booting VM for job B covers B', () => {
    expect(
      decideAdopt({
        queued: [queued(2)],
        supply: [bootingVm(2)],
      }),
    ).toEqual([]);
  });

  test('an idle registered runner covers any queued job in its group', () => {
    // Its runner registered and went idle, so it can take any matching queued job.
    expect(
      decideAdopt({
        queued: [queued(2)],
        supply: [idleRunner('runbox-1', { jobId: 1 })],
      }),
    ).toEqual([]);
  });

  test('reproduces the cross-assignment incident: the phantom VM does not hide job B', () => {
    // A's VM never registered a runner; B's runner was given to A, and B's VM was reaped, so B
    // is queued with only A's runner-less VM left. It must not cover B.
    const jobA = 149381206878;
    const jobB = 149381991241;
    expect(
      decideAdopt({
        queued: [queued(jobB)],
        supply: [bootingVm(jobA)],
      }),
    ).toEqual([jobB]);
  });

  test('ignores busy supply', () => {
    expect(
      decideAdopt({
        queued: [queued(1)],
        supply: [vm({ name: 'runbox-90', available: false })],
      }),
    ).toEqual([1]);
  });

  test('groups by repo and label independently', () => {
    expect(
      decideAdopt({
        queued: [queued(1, 'runbox', 'acme/widgets'), queued(2, 'runbox/cpu=8', 'acme/widgets')],
        supply: [idleRunner('runbox-90', { label: 'runbox', repo: 'acme/widgets' })],
      }),
    ).toEqual([2]);
  });

  test('starts a job whose trigger VM is busy running an older job', () => {
    // Job 7's trigger VM runbox-7 is busy running an older job, so it cannot cover job 7.
    expect(
      decideAdopt({
        queued: [queued(7)],
        supply: [vm({ name: 'runbox-7', available: false, jobId: 7 })],
      }),
    ).toEqual([7]);
  });

  test('starts exactly the deficit across several jobs', () => {
    expect(
      decideAdopt({
        queued: [queued(1), queued(2), queued(3), queued(4), queued(5)],
        supply: [idleRunner('runbox-90'), idleRunner('runbox-91')],
      }),
    ).toEqual([1, 2, 3]);
  });

  test('lists the jobs to start oldest first across repos and labels', () => {
    // The caller passes the queue oldest first; a cap on free slots must keep that order.
    expect(
      decideAdopt({
        queued: [queued(1, 'runbox'), queued(2, 'runbox/cpu=8'), queued(3, 'runbox')],
        supply: [],
      }),
    ).toEqual([1, 2, 3]);
  });

  test('one idle runner covers exactly one queued job, never more', () => {
    expect(
      decideAdopt({
        queued: [queued(1), queued(2), queued(3), queued(4)],
        supply: [idleRunner('runbox-90')],
      }),
    ).toHaveLength(3);
  });
});

describe('planAdopt', () => {
  const repoFreeSlots = () => Number.POSITIVE_INFINITY;
  const queued = (id: number, label = 'runbox', repo = 'acme/widgets'): QueuedMatch => ({
    id,
    repo,
    label,
  });

  test('passes over a full repo, so a newer job of another repo still starts', () => {
    const slots: Record<string, number> = { 'acme/busy': 1, 'acme/widgets': 5 };
    expect(
      planAdopt({
        queued: [
          queued(1, 'runbox', 'acme/busy'),
          queued(2, 'runbox', 'acme/busy'),
          queued(3),
          queued(4),
        ],
        supply: [],
        freeSlots: 2,
        repoFreeSlots: (repo) => slots[repo] ?? 0,
      }),
    ).toEqual({ start: [1, 3], waiting: 2 });
  });

  test('starts every uncovered job when there are enough free slots', () => {
    expect(
      planAdopt({ queued: [queued(1), queued(2)], supply: [], freeSlots: 5, repoFreeSlots }),
    ).toEqual({
      start: [1, 2],
      waiting: 0,
    });
  });

  test('starts at most the free slots, oldest first, and counts the rest as waiting', () => {
    expect(
      planAdopt({
        queued: [queued(1), queued(2, 'runbox/cpu=8'), queued(3), queued(4)],
        supply: [],
        freeSlots: 2,
        repoFreeSlots,
      }),
    ).toEqual({ start: [1, 2], waiting: 2 });
  });

  test('starts nothing when no slot is free', () => {
    expect(planAdopt({ queued: [queued(1)], supply: [], freeSlots: 0, repoFreeSlots })).toEqual({
      start: [],
      waiting: 1,
    });
  });

  test('a negative free-slot count (VMs over the limit) starts nothing', () => {
    expect(planAdopt({ queued: [queued(1)], supply: [], freeSlots: -3, repoFreeSlots })).toEqual({
      start: [],
      waiting: 1,
    });
  });
});
