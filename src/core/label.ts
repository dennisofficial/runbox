/** Pure parsing of `runs-on` labels into a VM spec. No I/O. */

export type RunnerSpec = {
  cpu: number;
  mem: number;
  disk: number;
};

export const DEFAULT_SPEC: RunnerSpec = { cpu: 2, mem: 8, disk: 30 };

const LIMITS = {
  cpu: { min: 1, max: 16 },
  mem: { min: 1, max: 64 },
  disk: { min: 10, max: 200 },
} as const;

type SpecKey = keyof RunnerSpec;

const isSpecKey = (key: string): key is SpecKey => key === 'cpu' || key === 'mem' || key === 'disk';

const parseInteger = (key: SpecKey, raw: string): number | null => {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  const { min, max } = LIMITS[key];
  if (value < min || value > max) return null;
  return value;
};

/**
 * Returns the spec for the first `ci` label, or null when no label starts with `ci`
 * and when a `ci/...` label is malformed (unknown key, bad or out-of-range value).
 */
export function parseRunsOn(labels: string[]): RunnerSpec | null {
  const label = labels.find((candidate) => candidate === 'ci' || candidate.startsWith('ci/'));
  if (label === undefined) return null;

  const spec: RunnerSpec = { ...DEFAULT_SPEC };
  if (label === 'ci') return spec;

  const seen = new Set<SpecKey>();
  for (const part of label.slice('ci/'.length).split('/')) {
    const [key, value, ...rest] = part.split('=');
    if (key === undefined || value === undefined || rest.length > 0) return null;
    if (!isSpecKey(key)) return null;
    if (seen.has(key)) return null;
    const parsed = parseInteger(key, value);
    if (parsed === null) return null;
    seen.add(key);
    spec[key] = parsed;
  }
  return spec;
}
