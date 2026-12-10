import { describe, expect, test } from 'bun:test';
import { canonicalLabel, DEFAULT_SPEC } from '../src/core/label';
import {
  CLAIM_DOCKER_TIMEOUT_MS,
  claimedJobIds,
  claimProbe,
  decidePoolDelete,
  decideRefill,
  decideStop,
  POOL_STALE_STOPPED_MS,
  POOL_STUCK_BOOT_MS,
  type PoolVm,
  parsePool,
  pickClaimable,
  poolCounts,
} from '../src/core/pool';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const IMAGE = 'ghcr.io/x/y@sha256:abc';

const vm = (overrides: Partial<PoolVm> = {}): PoolVm => ({
  id: 'id-1',
  name: 'runbox-pool-1',
  status: 'stopped',
  createdAt: NOW - MINUTE,
  label: 'runbox',
  image: IMAGE,
  claimed: false,
  jobId: null,
  vmType: 'vm',
  ...overrides,
});

describe('canonicalLabel', () => {
  test('collapses the default shape to plain runbox', () => {
    expect(canonicalLabel(DEFAULT_SPEC)).toBe('runbox');
    expect(canonicalLabel({ cpu: 4, mem: 8, disk: 30 })).toBe('runbox');
  });

  test('spells out any other shape', () => {
    expect(canonicalLabel({ cpu: 4, mem: 16, disk: 60 })).toBe('runbox/cpu=4/mem=16/disk=60');
  });
});

describe('parsePool', () => {
  test('parses count and canonical label per entry', () => {
    expect(parsePool('6xrunbox,2xrunbox/cpu=4/mem=16/disk=80')).toEqual([
      { count: 6, label: 'runbox', spec: { cpu: 4, mem: 8, disk: 30 } },
      { count: 2, label: 'runbox/cpu=4/mem=16/disk=80', spec: { cpu: 4, mem: 16, disk: 80 } },
    ]);
  });

  test('an empty string is no pool', () => {
    expect(parsePool('')).toEqual([]);
    expect(parsePool('   ')).toEqual([]);
  });

  test('normalizes a redundant default label to plain runbox', () => {
    expect(parsePool('3xrunbox/cpu=4/mem=8/disk=30')).toEqual([
      { count: 3, label: 'runbox', spec: { cpu: 4, mem: 8, disk: 30 } },
    ]);
  });

  test.each(['runbox', '6', '6x', '0xrunbox', '6xrunbox/cpu=0', '6xrunbox/gpu=1', '6runbox'])(
    'rejects %s',
    (raw: string) => {
      expect(() => parsePool(raw)).toThrow();
    },
  );
});

describe('poolCounts', () => {
  test('counts stopped, booting and claimed per label; an untyped VM counts as vm', () => {
    const counts = poolCounts([
      vm(),
      vm({ id: 'b', status: 'running' }),
      vm({ id: 'c', status: 'running', claimed: true, jobId: 7 }),
      vm({ id: 'd', label: 'runbox/cpu=8/mem=16/disk=60' }),
    ]);
    expect(counts.runbox?.vm).toEqual({ stopped: 1, booting: 1, claimed: 1 });
    expect(counts.runbox?.performance).toEqual({ stopped: 0, booting: 0, claimed: 0 });
    expect(counts['runbox/cpu=8/mem=16/disk=60']?.vm).toEqual({
      stopped: 1,
      booting: 0,
      claimed: 0,
    });
  });

  test('splits one label by VM type', () => {
    const counts = poolCounts([
      vm({ id: 'a' }),
      vm({ id: 'b', vmType: 'performance' }),
      vm({ id: 'c', vmType: 'performance', status: 'running' }),
    ]);
    expect(counts.runbox?.vm).toEqual({ stopped: 1, booting: 0, claimed: 0 });
    expect(counts.runbox?.performance).toEqual({ stopped: 1, booting: 1, claimed: 0 });
  });
});

describe('decideRefill', () => {
  const entry = { count: 3, label: 'runbox', spec: DEFAULT_SPEC };

  test('creates the missing VMs for a label', () => {
    expect(
      decideRefill({ entries: [entry], vms: [vm()], image: IMAGE, runningCount: 0, maxVms: 20 }),
    ).toEqual([
      { label: 'runbox', spec: DEFAULT_SPEC },
      { label: 'runbox', spec: DEFAULT_SPEC },
    ]);
  });

  test('counts booting and stopped VMs as existing', () => {
    const creates = decideRefill({
      entries: [entry],
      vms: [
        vm({ id: 'a' }),
        vm({ id: 'b', status: 'running' }),
        vm({ id: 'c', status: 'running' }),
      ],
      image: IMAGE,
      runningCount: 2,
      maxVms: 20,
    });
    expect(creates).toEqual([]);
  });

  test('does not count claimed VMs as available', () => {
    const creates = decideRefill({
      entries: [entry],
      vms: [vm({ claimed: true, jobId: 1 })],
      image: IMAGE,
      runningCount: 1,
      maxVms: 20,
    });
    expect(creates).toHaveLength(3);
  });

  test('ignores VMs built from another image', () => {
    const creates = decideRefill({
      entries: [entry],
      vms: [vm({ image: 'other' })],
      image: IMAGE,
      runningCount: 0,
      maxVms: 20,
    });
    expect(creates).toHaveLength(3);
  });

  test('stops creating when the running-VM headroom is used up', () => {
    const creates = decideRefill({
      entries: [entry],
      vms: [],
      image: IMAGE,
      runningCount: 19,
      maxVms: 20,
    });
    expect(creates).toHaveLength(1);
  });
});

describe('decideStop', () => {
  test('stops a ready, unclaimed, old-enough running VM', () => {
    const name = decideStop({
      vms: [vm({ status: 'running', createdAt: NOW - MINUTE })],
      readyNames: new Set(['runbox-pool-1']),
      now: NOW,
      minAgeMs: 30_000,
    });
    expect(name).toEqual(['runbox-pool-1']);
  });

  test('keeps a VM whose docker is not ready', () => {
    const name = decideStop({
      vms: [vm({ status: 'running' })],
      readyNames: new Set(),
      now: NOW,
      minAgeMs: 30_000,
    });
    expect(name).toEqual([]);
  });

  test('keeps a just-created VM inside the grace window', () => {
    const name = decideStop({
      vms: [vm({ status: 'running', createdAt: NOW - 10_000 })],
      readyNames: new Set(['runbox-pool-1']),
      now: NOW,
      minAgeMs: 30_000,
    });
    expect(name).toEqual([]);
  });
});

describe('decidePoolDelete', () => {
  const base = { image: IMAGE, now: NOW, maxLifetimeMs: 6 * 60 * MINUTE };

  test('deletes a VM built from another image at once', () => {
    expect(decidePoolDelete({ ...base, vms: [vm({ image: 'old' })] })).toEqual([
      { name: 'runbox-pool-1', reason: 'image-changed' },
    ]);
  });

  test('deletes a stuck booting VM past the window', () => {
    expect(
      decidePoolDelete({
        ...base,
        vms: [vm({ status: 'running', createdAt: NOW - POOL_STUCK_BOOT_MS - 1 })],
      }),
    ).toEqual([{ name: 'runbox-pool-1', reason: 'stuck-booting' }]);
  });

  test('never reaps a stopped VM for age until it is stale', () => {
    expect(
      decidePoolDelete({ ...base, vms: [vm({ status: 'stopped', createdAt: NOW - MINUTE })] }),
    ).toEqual([]);
    expect(
      decidePoolDelete({
        ...base,
        vms: [vm({ status: 'stopped', createdAt: NOW - POOL_STALE_STOPPED_MS - 1 })],
      }),
    ).toEqual([{ name: 'runbox-pool-1', reason: 'stale-stopped' }]);
  });

  test('deletes a claimed VM only past the max lifetime', () => {
    const young = vm({ status: 'running', claimed: true, jobId: 1, createdAt: NOW - MINUTE });
    expect(decidePoolDelete({ ...base, vms: [young] })).toEqual([]);
    const old = vm({
      status: 'running',
      claimed: true,
      jobId: 1,
      createdAt: NOW - 7 * 60 * MINUTE,
    });
    expect(decidePoolDelete({ ...base, vms: [old] })).toEqual([
      { name: 'runbox-pool-1', reason: 'max-lifetime' },
    ]);
  });
});

describe('pickClaimable', () => {
  test('picks the oldest stopped VM of the matching label and image', () => {
    const older = vm({ id: 'a', name: 'runbox-pool-a', createdAt: NOW - 2 * MINUTE });
    const newer = vm({ id: 'b', name: 'runbox-pool-b', createdAt: NOW - MINUTE });
    const pick = pickClaimable({
      vms: [newer, older],
      label: 'runbox',
      image: IMAGE,
      exclude: new Set(),
    });
    expect(pick?.name).toBe('runbox-pool-a');
  });

  test('returns null when nothing matches', () => {
    expect(
      pickClaimable({
        vms: [vm({ status: 'running' })],
        label: 'runbox',
        image: IMAGE,
        exclude: new Set(),
      }),
    ).toBeNull();
  });

  test('skips excluded names', () => {
    expect(
      pickClaimable({
        vms: [vm({ name: 'runbox-pool-1' })],
        label: 'runbox',
        image: IMAGE,
        exclude: new Set(['runbox-pool-1']),
      }),
    ).toBeNull();
  });
});

describe('claimedJobIds', () => {
  test('returns the job id of each claimed VM', () => {
    expect(
      claimedJobIds([vm({ claimed: true, jobId: 5 }), vm({ claimed: false, jobId: null })]),
    ).toEqual([5]);
  });
});

describe('claimProbe', () => {
  test('ready wins over any elapsed time', () => {
    expect(claimProbe({ ready: true, elapsedMs: CLAIM_DOCKER_TIMEOUT_MS * 10 })).toBe('ready');
  });

  test('waits before the deadline and gives up at it', () => {
    expect(claimProbe({ ready: false, elapsedMs: CLAIM_DOCKER_TIMEOUT_MS - 1 })).toBe('wait');
    expect(claimProbe({ ready: false, elapsedMs: CLAIM_DOCKER_TIMEOUT_MS })).toBe('give-up');
  });
});
