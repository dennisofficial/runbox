import { describe, expect, test } from 'bun:test';
import { parsePerfSchedule } from '../src/core/perf-schedule';
import { chooseVmType, isVmType, type PerfSetting } from '../src/core/vm-type';

const at = (iso: string): Date => new Date(iso);
const scheduled = (text: string): PerfSetting => ({
  mode: 'schedule',
  schedule: parsePerfSchedule(text),
});

describe('chooseVmType', () => {
  test('always is performance at any time', () => {
    expect(chooseVmType({ setting: { mode: 'always' }, now: at('2026-12-11T03:00:00Z') })).toBe(
      'performance',
    );
  });

  test('off is vm at any time', () => {
    expect(chooseVmType({ setting: { mode: 'off' }, now: at('2026-12-11T03:00:00Z') })).toBe('vm');
  });

  test('schedule: inside the window is performance, outside is vm', () => {
    const setting = scheduled('Mon-Fri 08:00-19:00 UTC');
    expect(chooseVmType({ setting, now: at('2026-12-07T12:00:00Z') })).toBe('performance');
    expect(chooseVmType({ setting, now: at('2026-12-07T07:59:00Z') })).toBe('vm');
    expect(chooseVmType({ setting, now: at('2026-12-07T19:00:00Z') })).toBe('vm');
  });

  test('schedule: a day list and a range select different days of the week', () => {
    const list = scheduled('Mon,Wed,Fri 09:00-17:00 UTC');
    expect(chooseVmType({ setting: list, now: at('2026-12-09T10:00:00Z') })).toBe('performance');
    expect(chooseVmType({ setting: list, now: at('2026-12-08T10:00:00Z') })).toBe('vm');
    const range = scheduled('Mon-Fri 09:00-17:00 UTC');
    expect(chooseVmType({ setting: range, now: at('2026-12-11T10:00:00Z') })).toBe('performance');
    expect(chooseVmType({ setting: range, now: at('2026-12-12T10:00:00Z') })).toBe('vm');
  });

  test('schedule: a window that wraps midnight, with the day check on the start day', () => {
    const setting = scheduled('Fri 22:00-06:00 UTC');
    expect(chooseVmType({ setting, now: at('2026-12-11T22:30:00Z') })).toBe('performance');
    // Saturday 01:00 is still Friday's window.
    expect(chooseVmType({ setting, now: at('2026-12-12T01:00:00Z') })).toBe('performance');
    expect(chooseVmType({ setting, now: at('2026-12-12T06:00:00Z') })).toBe('vm');
    expect(chooseVmType({ setting, now: at('2026-12-11T21:00:00Z') })).toBe('vm');
  });

  test('schedule: wall-clock fields follow the zone across a DST change', () => {
    const setting = scheduled('Mon-Fri 08:00-19:00 America/New_York');
    // 2026-03-06 is Friday, EST (UTC-5): 10:00 local is 15:00Z.
    expect(chooseVmType({ setting, now: at('2026-03-06T15:00:00Z') })).toBe('performance');
    // 2026-03-09 is Monday, EDT (UTC-4): 10:00 local is 14:00Z.
    expect(chooseVmType({ setting, now: at('2026-03-09T14:00:00Z') })).toBe('performance');
    // 07:00 local Monday (11:00Z in EDT) is outside the 08:00 start.
    expect(chooseVmType({ setting, now: at('2026-03-09T11:00:00Z') })).toBe('vm');
  });
});

describe('parsePerfSchedule', () => {
  test('parses days, times and zone', () => {
    const schedule = parsePerfSchedule('Mon-Fri 08:00-19:00 America/New_York');
    expect([...schedule.days].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(schedule.start).toBe(8 * 60);
    expect(schedule.end).toBe(19 * 60);
    expect(schedule.zone).toBe('America/New_York');
  });

  test('accepts * for every day and case-insensitive names', () => {
    expect([...parsePerfSchedule('* 00:00-01:00 UTC').days]).toHaveLength(7);
    expect([...parsePerfSchedule('mon-fri 08:00-19:00 UTC').days].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  test('a wrapping day range includes the tail days', () => {
    expect([...parsePerfSchedule('Sat-Mon 08:00-19:00 UTC').days].sort()).toEqual([0, 1, 6]);
  });

  test('rejects a bad format, time, equal bounds, day and zone', () => {
    expect(() => parsePerfSchedule('Mon-Fri 08:00-19:00')).toThrow('expected');
    expect(() => parsePerfSchedule('Mon-Fri 25:00-19:00 UTC')).toThrow('bad time');
    expect(() => parsePerfSchedule('Mon-Fri 08:00-08:00 UTC')).toThrow('equal');
    expect(() => parsePerfSchedule('Funday 08:00-19:00 UTC')).toThrow('unknown day');
    expect(() => parsePerfSchedule('Mon-Fri 08:00-19:00 Mars/Base')).toThrow('unknown zone');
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
