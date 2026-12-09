import { describe, expect, test } from 'bun:test';
import { toResources } from '../src/agent37/client';
import { DEFAULT_SPEC, parseRunsOn } from '../src/core/label';

describe('parseRunsOn', () => {
  const spec = (labels: string[]) => parseRunsOn(labels);

  test('returns null when no label starts with runbox', () => {
    expect(spec(['ubuntu-latest'])).toBeNull();
    expect(spec([])).toBeNull();
    expect(spec(['self-hosted', 'linux'])).toBeNull();
  });

  test('does not match a label that only starts with runbox as a word prefix', () => {
    expect(spec(['runboxes'])).toBeNull();
    expect(spec(['runbox2'])).toBeNull();
  });

  test('plain runbox returns the defaults', () => {
    expect(spec(['self-hosted', 'runbox'])).toEqual({ cpu: 4, mem: 8, disk: 30 });
    expect(DEFAULT_SPEC).toEqual({ cpu: 4, mem: 8, disk: 30 });
  });

  test('parses every key, in any order', () => {
    expect(spec(['runbox/cpu=4/mem=16/disk=60'])).toEqual({ cpu: 4, mem: 16, disk: 60 });
    expect(spec(['runbox/disk=60/mem=16/cpu=4'])).toEqual({ cpu: 4, mem: 16, disk: 60 });
  });

  test('fills unspecified keys with the defaults', () => {
    expect(spec(['runbox/cpu=8'])).toEqual({ cpu: 8, mem: 8, disk: 30 });
    expect(spec(['runbox/mem=32/disk=100'])).toEqual({ cpu: 4, mem: 32, disk: 100 });
  });

  test('accepts the inclusive limits', () => {
    expect(spec(['runbox/cpu=1/mem=1/disk=10'])).toEqual({ cpu: 1, mem: 1, disk: 10 });
    expect(spec(['runbox/cpu=16/mem=64/disk=200'])).toEqual({ cpu: 16, mem: 64, disk: 200 });
  });

  test.each([
    ['runbox/cpu=0'],
    ['runbox/cpu=17'],
    ['runbox/mem=65'],
    ['runbox/mem=0'],
    ['runbox/disk=9'],
    ['runbox/disk=201'],
    ['runbox/cpu=abc'],
    ['runbox/cpu=4.5'],
    ['runbox/cpu=-1'],
    ['runbox/gpu=1'],
    ['runbox/cpu=4/cpu=8'],
    ['runbox/cpu'],
    ['runbox/cpu=4='],
    ['runbox//cpu=4'],
  ])('rejects %s', (label: string) => {
    expect(spec([label])).toBeNull();
  });

  test('takes the first runbox label and ignores later ones', () => {
    expect(spec(['runbox/cpu=4', 'runbox/cpu=8'])).toEqual({ cpu: 4, mem: 8, disk: 30 });
  });
});

describe('toResources', () => {
  test('maps the default 4/8/30 onto the 4 vCPU / 8 GB shape', () => {
    expect(toResources({ cpu: 4, mem: 8, disk: 30 })).toEqual({ cpu: 4, memory: 8, disk: 30 });
  });

  test('picks the smallest shape that covers the request', () => {
    expect(toResources({ cpu: 2, mem: 4, disk: 12 })).toEqual({ cpu: 2, memory: 4, disk: 12 });
    expect(toResources({ cpu: 4, mem: 16, disk: 60 })).toEqual({ cpu: 4, memory: 16, disk: 60 });
    expect(toResources({ cpu: 4, mem: 32, disk: 100 })).toEqual({ cpu: 4, memory: 32, disk: 100 });
    expect(toResources({ cpu: 8, mem: 64, disk: 100 })).toEqual({ cpu: 8, memory: 64, disk: 100 });
  });

  test('rounds a request up to the next shape and clamps the disk', () => {
    expect(toResources({ cpu: 3, mem: 5, disk: 40 })).toEqual({ cpu: 4, memory: 8, disk: 40 });
    expect(toResources({ cpu: 4, mem: 8, disk: 200 })).toEqual({ cpu: 4, memory: 8, disk: 100 });
  });

  test('throws when no shape covers the request', () => {
    expect(() => toResources({ cpu: 16, mem: 64, disk: 100 })).toThrow('no Agent37 shape');
  });
});
