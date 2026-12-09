import { describe, expect, test } from 'bun:test';
import { decideQueued, decideReap, type JobState, type Vm } from '../src/core/decide';

const installation = {
  enabled: true,
  maxVms: 10,
  allowPublicRepos: false,
  agent37Key: 'sk_test_key',
};

const base = {
  job: { id: 1, labels: ['self-hosted', 'ci'] },
  installation,
  runningVmCount: 0,
  repoIsPublic: false,
};

describe('decideQueued', () => {
  test('starts a private repo job with a ci label', () => {
    expect(decideQueued(base)).toEqual({ kind: 'start', spec: { cpu: 2, mem: 8, disk: 30 } });
  });

  test('passes the parsed spec through', () => {
    expect(decideQueued({ ...base, job: { id: 1, labels: ['ci/cpu=8/mem=64/disk=100'] } })).toEqual(
      { kind: 'start', spec: { cpu: 8, mem: 64, disk: 100 } },
    );
  });

  test('skip no-label', () => {
    expect(decideQueued({ ...base, job: { id: 1, labels: ['ubuntu-latest'] } })).toEqual({
      kind: 'skip',
      reason: 'no-label',
    });
    expect(decideQueued({ ...base, job: { id: 1, labels: ['ci/cpu=99'] } })).toEqual({
      kind: 'skip',
      reason: 'no-label',
    });
  });

  test('skip public-repo-blocked unless the installation allows public repos', () => {
    expect(decideQueued({ ...base, repoIsPublic: true })).toEqual({
      kind: 'skip',
      reason: 'public-repo-blocked',
    });
    expect(
      decideQueued({
        ...base,
        repoIsPublic: true,
        installation: { ...installation, allowPublicRepos: true },
      }),
    ).toEqual({ kind: 'start', spec: { cpu: 2, mem: 8, disk: 30 } });
  });

  test('skip max-vms at the limit', () => {
    expect(decideQueued({ ...base, runningVmCount: 10 })).toEqual({
      kind: 'skip',
      reason: 'max-vms',
    });
    expect(decideQueued({ ...base, runningVmCount: 9 })).toEqual({
      kind: 'start',
      spec: { cpu: 2, mem: 8, disk: 30 },
    });
  });

  test('skip no-agent37-key when the key is missing or empty', () => {
    expect(decideQueued({ ...base, installation: { ...installation, agent37Key: null } })).toEqual({
      kind: 'skip',
      reason: 'no-agent37-key',
    });
    expect(decideQueued({ ...base, installation: { ...installation, agent37Key: '' } })).toEqual({
      kind: 'skip',
      reason: 'no-agent37-key',
    });
  });

  test('skip installation-disabled when absent or disabled', () => {
    expect(decideQueued({ ...base, installation: null })).toEqual({
      kind: 'skip',
      reason: 'installation-disabled',
    });
    expect(decideQueued({ ...base, installation: { ...installation, enabled: false } })).toEqual({
      kind: 'skip',
      reason: 'installation-disabled',
    });
  });

  test('answers no-label before installation state', () => {
    expect(
      decideQueued({
        ...base,
        job: { id: 1, labels: ['ubuntu-latest'] },
        installation: null,
      }),
    ).toEqual({ kind: 'skip', reason: 'no-label' });
  });
});

describe('decideReap', () => {
  const now = 1_800_000_000_000;
  const minute = 60_000;
  const vm = (overrides: Partial<Vm> = {}): Vm => ({
    id: 'vm-1',
    name: 'ci-1',
    createdAt: now - 60_000,
    runnerAttachedAt: now - 30_000,
    ...overrides,
  });

  test('deletes a VM whose job completed', () => {
    const jobs: JobState[] = [{ vmName: 'ci-1', status: 'completed' }];
    expect(decideReap({ vms: [vm()], jobs, now })).toEqual([{ vm: vm(), reason: 'job-completed' }]);
  });

  test('deletes a VM with no job row', () => {
    expect(decideReap({ vms: [vm()], jobs: [], now })).toEqual([
      { vm: vm(), reason: 'job-missing' },
    ]);
  });

  test('deletes a VM older than six hours even while running', () => {
    const jobs: JobState[] = [{ vmName: 'ci-1', status: 'running' }];
    const old = vm({ createdAt: now - 6 * 60 * minute - 1 });
    expect(decideReap({ vms: [old], jobs, now })).toEqual([{ vm: old, reason: 'max-lifetime' }]);
  });

  test('keeps a VM under six hours', () => {
    const jobs: JobState[] = [{ vmName: 'ci-1', status: 'running' }];
    expect(decideReap({ vms: [vm({ createdAt: now - 5 * 60 * minute })], jobs, now })).toEqual([]);
  });

  test('deletes a VM with no runner after ten minutes', () => {
    const jobs: JobState[] = [{ vmName: 'ci-1', status: 'starting' }];
    const idle = vm({ createdAt: now - 10 * minute - 1, runnerAttachedAt: null });
    expect(decideReap({ vms: [idle], jobs, now })).toEqual([{ vm: idle, reason: 'no-runner' }]);
  });

  test('keeps a VM with no runner inside the grace window', () => {
    const jobs: JobState[] = [{ vmName: 'ci-1', status: 'starting' }];
    expect(
      decideReap({ vms: [vm({ createdAt: now - 5 * minute, runnerAttachedAt: null })], jobs, now }),
    ).toEqual([]);
  });

  test('keeps a skipped job VM only while it is young, deletes it as job-missing if the row has no vm', () => {
    const jobs: JobState[] = [{ vmName: '', status: 'skipped' }];
    expect(decideReap({ vms: [vm()], jobs, now })).toEqual([{ vm: vm(), reason: 'job-missing' }]);
  });

  test('handles several VMs in one pass', () => {
    const done = vm({ id: 'vm-a', name: 'ci-a' });
    const live = vm({ id: 'vm-b', name: 'ci-b' });
    const jobs: JobState[] = [
      { vmName: 'ci-a', status: 'completed' },
      { vmName: 'ci-b', status: 'running' },
    ];
    expect(decideReap({ vms: [done, live], jobs, now })).toEqual([
      { vm: done, reason: 'job-completed' },
    ]);
  });
});
