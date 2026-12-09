import { describe, expect, test } from 'bun:test';
import { DEFAULT_SPEC, parseRunsOn } from '../src/core/label';

describe('parseRunsOn', () => {
  const spec = (labels: string[]) => parseRunsOn(labels);

  test('returns null when no label starts with ci', () => {
    expect(spec(['ubuntu-latest'])).toBeNull();
    expect(spec([])).toBeNull();
    expect(spec(['self-hosted', 'linux'])).toBeNull();
  });

  test('does not match a label that only starts with ci as a word prefix', () => {
    expect(spec(['circus'])).toBeNull();
    expect(spec(['ci2'])).toBeNull();
  });

  test('plain ci returns the defaults', () => {
    expect(spec(['self-hosted', 'ci'])).toEqual({ cpu: 2, mem: 8, disk: 30 });
    expect(DEFAULT_SPEC).toEqual({ cpu: 2, mem: 8, disk: 30 });
  });

  test('parses every key, in any order', () => {
    expect(spec(['ci/cpu=4/mem=16/disk=60'])).toEqual({ cpu: 4, mem: 16, disk: 60 });
    expect(spec(['ci/disk=60/mem=16/cpu=4'])).toEqual({ cpu: 4, mem: 16, disk: 60 });
  });

  test('fills unspecified keys with the defaults', () => {
    expect(spec(['ci/cpu=8'])).toEqual({ cpu: 8, mem: 8, disk: 30 });
    expect(spec(['ci/mem=32/disk=100'])).toEqual({ cpu: 2, mem: 32, disk: 100 });
  });

  test('accepts the inclusive limits', () => {
    expect(spec(['ci/cpu=1/mem=1/disk=10'])).toEqual({ cpu: 1, mem: 1, disk: 10 });
    expect(spec(['ci/cpu=16/mem=64/disk=200'])).toEqual({ cpu: 16, mem: 64, disk: 200 });
  });

  test.each([
    ['ci/cpu=0'],
    ['ci/cpu=17'],
    ['ci/mem=65'],
    ['ci/mem=0'],
    ['ci/disk=9'],
    ['ci/disk=201'],
    ['ci/cpu=abc'],
    ['ci/cpu=4.5'],
    ['ci/cpu=-1'],
    ['ci/gpu=1'],
    ['ci/cpu=4/cpu=8'],
    ['ci/cpu'],
    ['ci/cpu=4='],
    ['ci//cpu=4'],
  ])('rejects %s', (label: string) => {
    expect(spec([label])).toBeNull();
  });

  test('takes the first ci label and ignores later ones', () => {
    expect(spec(['ci/cpu=4', 'ci/cpu=8'])).toEqual({ cpu: 4, mem: 8, disk: 30 });
  });
});
