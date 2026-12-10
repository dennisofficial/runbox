import { describe, expect, test } from 'bun:test';
import { chooseVmType, isVmType } from '../src/core/vm-type';

describe('chooseVmType', () => {
  test('a share of 0 is always vm, even at the top of the random range', () => {
    expect(chooseVmType({ share: 0, random: () => 0 })).toBe('vm');
    expect(chooseVmType({ share: 0, random: () => 0.999 })).toBe('vm');
  });

  test('a share of 1 is always performance', () => {
    expect(chooseVmType({ share: 1, random: () => 0 })).toBe('performance');
    expect(chooseVmType({ share: 1, random: () => 0.999 })).toBe('performance');
  });

  test('splits on the share: below it performance, at or above it vm', () => {
    expect(chooseVmType({ share: 0.5, random: () => 0.49 })).toBe('performance');
    expect(chooseVmType({ share: 0.5, random: () => 0.5 })).toBe('vm');
    expect(chooseVmType({ share: 0.5, random: () => 0.99 })).toBe('vm');
  });

  test('takes each decision from a fresh draw of the injected source', () => {
    const draws = [0.9, 0.1];
    let calls = 0;
    const random = (): number => draws[calls++] ?? 1;
    expect(chooseVmType({ share: 0.5, random })).toBe('vm');
    expect(chooseVmType({ share: 0.5, random })).toBe('performance');
    expect(calls).toBe(2);
  });
});

describe('isVmType', () => {
  test('accepts only the two Agent37 instance types', () => {
    expect(isVmType('vm')).toBe(true);
    expect(isVmType('performance')).toBe(true);
    expect(isVmType(undefined)).toBe(false);
    expect(isVmType('default')).toBe(false);
  });
});
