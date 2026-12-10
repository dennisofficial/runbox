/**
 * Pure A/B choice between the two Agent37 VM types. No I/O, no clock: the caller passes the
 * probability and a random source, so a test pins the outcome without stubbing Math.random.
 */

export type VmType = 'vm' | 'performance';

export const isVmType = (value: string | undefined): value is VmType =>
  value === 'vm' || value === 'performance';

/**
 * Picks `performance` with probability `share`, else `vm`. `share` is `RUNBOX_PERF_SHARE`, a
 * probability in [0, 1]; `random()` returns a number in [0, 1), as `Math.random` does.
 */
export function chooseVmType(input: { share: number; random: () => number }): VmType {
  return input.random() < input.share ? 'performance' : 'vm';
}
