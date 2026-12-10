import { describe, expect, test } from 'bun:test';
import { ownedVms } from '../src/core/scope';

const vm = (id: string, app_id?: string) => ({
  id,
  name: id,
  metadata: app_id === undefined ? undefined : { app_id },
});

describe('ownedVms', () => {
  test('keeps only VMs whose app_id matches this deployment', () => {
    const vms = [vm('a', '123'), vm('b', '456'), vm('c', '123')];
    expect(ownedVms(vms, 123).map((found) => found.id)).toEqual(['a', 'c']);
  });

  test('treats a VM with no app_id as foreign', () => {
    expect(ownedVms([vm('a')], 123)).toEqual([]);
  });

  test('treats a VM with no metadata as foreign', () => {
    const vms = [
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b', metadata: { app_id: '123' } },
    ];
    expect(ownedVms(vms, 123).map((found) => found.id)).toEqual(['b']);
  });

  test('compares the app id as a string of the number it is given', () => {
    expect(ownedVms([vm('a', '123')], 123)).toHaveLength(1);
    expect(ownedVms([vm('a', '0123')], 123)).toHaveLength(0);
  });
});
