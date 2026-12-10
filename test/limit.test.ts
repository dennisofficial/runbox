import { describe, expect, test } from 'bun:test';
import { isBeyondMaxVms } from '../src/core/limit';

const vm = (name: string, createdAt: number) => ({ name, createdAt });

describe('isBeyondMaxVms', () => {
  test('keeps a VM whose rank is under the limit', () => {
    expect(
      isBeyondMaxVms({
        vms: [vm('runbox-1', 1000), vm('runbox-2', 2000)],
        maxVms: 2,
        selfName: 'runbox-2',
      }),
    ).toBe(false);
  });

  test('deletes the VM whose rank is at or past the limit', () => {
    expect(
      isBeyondMaxVms({
        vms: [vm('runbox-1', 1000), vm('runbox-2', 2000)],
        maxVms: 1,
        selfName: 'runbox-2',
      }),
    ).toBe(true);
  });

  test('ranks by createdAt first, so the newest VM is over the limit', () => {
    expect(
      isBeyondMaxVms({
        vms: [vm('runbox-9', 5000), vm('runbox-1', 1000)],
        maxVms: 1,
        selfName: 'runbox-9',
      }),
    ).toBe(true);
  });

  test('two concurrent creates at the limit: exactly one survives', () => {
    // Both webhooks slipped past the pre-create count and both VMs now exist at the same instant.
    const snapshot = [vm('runbox-42', 7000), vm('runbox-43', 7000)];
    const survivors = snapshot.filter(
      (candidate) => !isBeyondMaxVms({ vms: snapshot, maxVms: 1, selfName: candidate.name }),
    );
    expect(survivors.map((found) => found.name)).toEqual(['runbox-42']);
  });

  test('a VM missing from the list is not deleted', () => {
    expect(
      isBeyondMaxVms({
        vms: [vm('runbox-1', 1000)],
        maxVms: 1,
        selfName: 'runbox-99',
      }),
    ).toBe(false);
  });
});
