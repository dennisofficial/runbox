/** Pure parsing of `runs-on` labels into a VM spec. No I/O. */

export type RunnerSpec = {
  cpu: number;
  mem: number;
  disk: number;
};

/** Agent37 has no 2 vCPU / 8 GB shape, so the default is the 4 vCPU / 8 GB one. */
export const DEFAULT_SPEC: RunnerSpec = { cpu: 4, mem: 8, disk: 30 };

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

/** The first `runbox` or `runbox/...` label, or null. The label is the job's routing token. */
export function runboxLabel(labels: string[]): string | null {
  return (
    labels.find((candidate) => candidate === 'runbox' || candidate.startsWith('runbox/')) ?? null
  );
}

/**
 * The label a spec round-trips to: `runbox` for the default shape, else the full `runbox/...`
 * label. Two job labels that parse to the same spec share one pool entry, so the pool matches on
 * this label, not on the raw job label.
 */
export function canonicalLabel(spec: RunnerSpec): string {
  if (
    spec.cpu === DEFAULT_SPEC.cpu &&
    spec.mem === DEFAULT_SPEC.mem &&
    spec.disk === DEFAULT_SPEC.disk
  ) {
    return 'runbox';
  }
  return `runbox/cpu=${spec.cpu}/mem=${spec.mem}/disk=${spec.disk}`;
}

/**
 * Returns the spec for the first `runbox` label, or null when no label starts with `runbox`
 * and when a `runbox/...` label is malformed (unknown key, bad or out-of-range value).
 */
export function parseRunsOn(labels: string[]): RunnerSpec | null {
  const label = runboxLabel(labels);
  if (label === null) return null;

  const spec: RunnerSpec = { ...DEFAULT_SPEC };
  if (label === 'runbox') return spec;

  const seen = new Set<SpecKey>();
  for (const part of label.slice('runbox/'.length).split('/')) {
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
