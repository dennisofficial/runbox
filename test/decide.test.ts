import { describe, expect, test } from 'bun:test';
import { decideQueued, decideReap, isForkRun, type VmWithJob } from '../src/core/decide';

const base = {
  job: { id: 1, labels: ['self-hosted', 'runbox'] },
  maxVms: 10,
  allowPublicRepos: false,
  runningVmCount: 0,
  repoIsPublic: false,
  runFromFork: false,
};

describe('decideQueued', () => {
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
  const vmWith = (job: VmWithJob['job'], overrides: Partial<VmWithJob['vm']> = {}): VmWithJob => ({
    vm: { id: 'vm-1', name: 'runbox-1', createdAt: now - 60_000, ...overrides },
    job,
  });

  test('deletes a VM whose job completed', () => {
    const entry = vmWith('completed');
    expect(decideReap({ vms: [entry], now })).toEqual([{ vm: entry.vm, reason: 'job-completed' }]);
  });

  test('deletes a VM whose job is missing', () => {
    const entry = vmWith('missing');
    expect(decideReap({ vms: [entry], now })).toEqual([{ vm: entry.vm, reason: 'job-missing' }]);
  });

  test('deletes a VM older than six hours even while in progress', () => {
    const entry = vmWith('in_progress', { createdAt: now - 6 * 60 * minute - 1 });
    expect(decideReap({ vms: [entry], now })).toEqual([{ vm: entry.vm, reason: 'max-lifetime' }]);
  });

  test('keeps a VM under six hours', () => {
    expect(
      decideReap({ vms: [vmWith('in_progress', { createdAt: now - 5 * 60 * minute })], now }),
    ).toEqual([]);
  });

  test('deletes a still-queued VM after ten minutes without a runner', () => {
    const entry = vmWith('queued', { createdAt: now - 10 * minute - 1 });
    expect(decideReap({ vms: [entry], now })).toEqual([{ vm: entry.vm, reason: 'no-runner' }]);
  });

  test('keeps a still-queued VM inside the grace window', () => {
    expect(decideReap({ vms: [vmWith('queued', { createdAt: now - 5 * minute })], now })).toEqual(
      [],
    );
  });

  test('keeps an unknown-status VM while young, reaps it past the lifetime', () => {
    expect(decideReap({ vms: [vmWith('unknown')], now })).toEqual([]);
    const old = vmWith('unknown', { createdAt: now - 6 * 60 * minute - 1 });
    expect(decideReap({ vms: [old], now })).toEqual([{ vm: old.vm, reason: 'max-lifetime' }]);
  });

  test('handles several VMs in one pass', () => {
    const done = vmWith('completed', { id: 'vm-a', name: 'runbox-a' });
    const live = vmWith('in_progress', { id: 'vm-b', name: 'runbox-b' });
    expect(decideReap({ vms: [done, live], now })).toEqual([
      { vm: done.vm, reason: 'job-completed' },
    ]);
  });
});
