/** Pure per-repo VM limits, from `RUNBOX_REPO_MAX_VMS`. No I/O. */

export type RepoLimits = {
  /** The limit of a repo with no entry of its own; null = only the deployment limit applies. */
  fallback: number | null;
  /** Limits by lowercase `owner/repo`: GitHub names are case-insensitive. */
  byRepo: ReadonlyMap<string, number>;
};

export const NO_REPO_LIMITS: RepoLimits = { fallback: null, byRepo: new Map() };

const parseLimit = (raw: string): number => {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`"${raw}" is not a positive integer`);
  }
  return value;
};

/**
 * Parses a comma-separated list: a bare number is the limit of every repo, `owner/repo=<n>` is the
 * limit of one. `4,acme/widgets=8` gives acme/widgets 8 VMs and every other repo 4.
 */
export function parseRepoLimits(input: string): RepoLimits {
  let fallback: number | null = null;
  const byRepo = new Map<string, number>();
  for (const entry of input.split(',').map((part) => part.trim())) {
    const separator = entry.indexOf('=');
    if (separator === -1) {
      if (fallback !== null) throw new Error('more than one default limit');
      fallback = parseLimit(entry);
      continue;
    }
    const repo = entry.slice(0, separator).trim().toLowerCase();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`"${repo}" is not owner/repo`);
    if (byRepo.has(repo)) throw new Error(`more than one limit for ${repo}`);
    byRepo.set(repo, parseLimit(entry.slice(separator + 1).trim()));
  }
  return { fallback, byRepo };
}

/** The most VMs one repo may have; Infinity when no limit is set for it. */
export function repoMaxVms(limits: RepoLimits, repo: string): number {
  return limits.byRepo.get(repo.toLowerCase()) ?? limits.fallback ?? Number.POSITIVE_INFINITY;
}

/** The VMs that belong to one repo, from the `repo` in their metadata. */
export function vmsOfRepo<T extends { metadata?: Record<string, string> | null }>(
  vms: readonly T[],
  repo: string,
): T[] {
  const wanted = repo.toLowerCase();
  return vms.filter((vm) => vm.metadata?.repo?.toLowerCase() === wanted);
}
