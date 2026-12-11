import { isWithinSchedule, type PerfSchedule } from './perf-schedule';

/** Pure choice of Agent37 VM type by mode, with no I/O and no randomness. */

export type VmType = 'vm' | 'performance';

export const isVmType = (value: string | undefined): value is VmType =>
  value === 'vm' || value === 'performance';

/** The `RUNBOX_PERF_MODE` setting: `always`, `off`, or `schedule` with a parsed window. */
export type PerfSetting =
  | { mode: 'always' }
  | { mode: 'off' }
  | { mode: 'schedule'; schedule: PerfSchedule };

/** `always` and `off` are fixed; `schedule` reads the injected clock against its window. */
export function chooseVmType(input: { setting: PerfSetting; now: Date }): VmType {
  switch (input.setting.mode) {
    case 'always':
      return 'performance';
    case 'off':
      return 'vm';
    case 'schedule':
      return isWithinSchedule(input.setting.schedule, input.now) ? 'performance' : 'vm';
  }
}
