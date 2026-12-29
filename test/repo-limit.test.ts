import { describe, expect, test } from 'bun:test';
import { NO_REPO_LIMITS, parseRepoLimits, repoMaxVms, vmsOfRepo } from '../src/core/repo-limit';

describe('parseRepoLimits', () => {
  test('a bare number is the limit of every repo', () => {
    const limits = parseRepoLimits('6');
    expect(repoMaxVms(limits, 'acme/widgets')).toBe(6);
    expect(repoMaxVms(limits, 'acme/other')).toBe(6);
  });

  test('a repo entry wins over the default, whatever its case and spaces', () => {
    const limits = parseRepoLimits('4, Acme/Widgets = 8');
    expect(repoMaxVms(limits, 'acme/widgets')).toBe(8);
    expect(repoMaxVms(limits, 'ACME/widgets')).toBe(8);
    expect(repoMaxVms(limits, 'acme/other')).toBe(4);
  });

  test('without a default, a repo with no entry has no limit of its own', () => {
    const limits = parseRepoLimits('acme/widgets=2');
    expect(repoMaxVms(limits, 'acme/widgets')).toBe(2);
    expect(repoMaxVms(limits, 'acme/other')).toBe(Number.POSITIVE_INFINITY);
    expect(repoMaxVms(NO_REPO_LIMITS, 'acme/widgets')).toBe(Number.POSITIVE_INFINITY);
  });

  test.each([
    '',
    '0',
    '-1',
    '1.5',
    'many',
    '4,5',
    '4,',
    'acme=2',
    'acme/widgets=',
    'acme/widgets=0',
    'acme/widgets=1,ACME/widgets=2',
  ])('rejects %p', (input) => {
    expect(() => parseRepoLimits(input)).toThrow();
  });
});

describe('vmsOfRepo', () => {
  test('keeps the VMs whose metadata names the repo', () => {
    const vms = [
      { name: 'a', metadata: { repo: 'Acme/widgets' } },
      { name: 'b', metadata: { repo: 'acme/other' } },
      { name: 'c', metadata: null },
      { name: 'd' },
    ];
    expect(vmsOfRepo(vms, 'acme/widgets').map((vm) => vm.name)).toEqual(['a']);
  });
});
