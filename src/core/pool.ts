import { canonicalLabel, parseRunsOn, type RunnerSpec } from './label';
import type { VmType } from './vm-type';

/**
 * Pure decisions for the warm pool: a set of pre-booted, stopped VMs kept ready per label so a
 * queued job starts in seconds instead of paying the image's cold boot. No I/O, no clock.
 */

/** One `RUNBOX_POOL` entry: how many stopped VMs to keep for a canonical label, and its shape. */
export type PoolEntry = {
  count: number;
  /** The canonical `runbox[...]` label the pool keeps VMs for. */
  label: string;
  spec: RunnerSpec;
};

/**
 * Parses `RUNBOX_POOL`: a comma list of `<count>x<label>`, e.g. `6xrunbox,2xrunbox/cpu=4/mem=16`.
 * An empty string means no pool. Each label is parsed by `parseRunsOn` and stored canonically, so
 * `runbox` and `runbox/cpu=4/mem=8/disk=30` are the same entry.
 */
export function parsePool(raw: string): PoolEntry[] {
  const entries: PoolEntry[] = [];
  for (const token of raw.split(',').map((part) => part.trim())) {
    if (token === '') continue;
    const match = /^(\d+)x(.+)$/.exec(token);
    if (match === null) throw new Error(`invalid RUNBOX_POOL entry: ${token}`);
    const count = Number(match[1]);
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`invalid RUNBOX_POOL count: ${token}`);
    }
    const spec = parseRunsOn([match[2] ?? '']);
    if (spec === null) throw new Error(`invalid RUNBOX_POOL label: ${token}`);
    entries.push({ count, label: canonicalLabel(spec), spec });
  }
  return entries;
}

/** A pool VM reduced to what the pool decisions read. A pool VM has no runner until claimed. */
export type PoolVm = {
  id: string;
  name: string;
  /** Agent37 status: `stopped`, `running`, or a transient one. */
  status: string;
  createdAt: number;
  /** Metadata `label`, canonical. Empty when the VM predates the pool. */
  label: string;
  /** Metadata `image`: the digest the VM was booted from. Empty when missing. */
  image: string;
  /** True once a queued job has claimed the VM (metadata `state: claimed`). */
  claimed: boolean;
  /** Metadata `job_id` recorded at claim, for adoption dedupe. Null until claimed. */
  jobId: number | null;
  /** Metadata `vm_type`: the Agent37 instance type the VM was created as. */
  vmType: VmType;
};

/** Pool counts per label, for the status endpoint: stopped, booting (running, unclaimed), claimed. */
export type PoolLabelCounts = { stopped: number; booting: number; claimed: number };

/** Pool counts per label and VM type, for the status endpoint. */
export type PoolCounts = Record<string, Record<VmType, PoolLabelCounts>>;

const emptyCounts = (): PoolLabelCounts => ({ stopped: 0, booting: 0, claimed: 0 });

export function poolCounts(vms: readonly PoolVm[]): PoolCounts {
  const counts: PoolCounts = {};
  for (const vm of vms) {
    const byType = counts[vm.label] ?? { vm: emptyCounts(), performance: emptyCounts() };
    counts[vm.label] = byType;
    const row = byType[vm.vmType];
    if (vm.claimed) row.claimed += 1;
    else if (vm.status === 'stopped') row.stopped += 1;
    else if (vm.status === 'running') row.booting += 1;
  }
  return counts;
}

/** A stopped, current-image, unclaimed VM with a matching label is available to claim. */
const isAvailable = (vm: PoolVm, label: string, image: string): boolean =>
  vm.status === 'stopped' && !vm.claimed && vm.label === label && vm.image === image;

/**
 * Refill: how many pool VMs to create. For each entry, count the stopped and booting VMs of that
 * label built from the current image; create the rest. Creating a VM runs it until reconcile stops
 * it, so creation is capped by the running-VM headroom below `maxVms`.
 */
export function decideRefill(input: {
  entries: readonly PoolEntry[];
  vms: readonly PoolVm[];
  image: string;
  runningCount: number;
  maxVms: number;
}): Array<{ label: string; spec: RunnerSpec }> {
  let capacity = Math.max(0, input.maxVms - input.runningCount);
  const creates: Array<{ label: string; spec: RunnerSpec }> = [];
  for (const entry of input.entries) {
    const existing = input.vms.filter(
      (vm) =>
        !vm.claimed &&
        vm.label === entry.label &&
        vm.image === input.image &&
        (vm.status === 'stopped' || vm.status === 'running'),
    ).length;
    let missing = Math.max(0, entry.count - existing);
    while (missing > 0 && capacity > 0) {
      creates.push({ label: entry.label, spec: entry.spec });
      missing -= 1;
      capacity -= 1;
    }
  }
  return creates;
}

/**
 * Which booting pool VMs are ready to stop: running, unclaimed, docker ready, and older than a
 * small grace so a just-created VM is not stopped before dockerd is up.
 */
export function decideStop(input: {
  vms: readonly PoolVm[];
  readyNames: ReadonlySet<string>;
  now: number;
  minAgeMs: number;
}): string[] {
  return input.vms
    .filter(
      (vm) =>
        vm.status === 'running' &&
        !vm.claimed &&
        input.readyNames.has(vm.name) &&
        input.now - vm.createdAt > input.minAgeMs,
    )
    .map((vm) => vm.name);
}

/**
 * How long a started pool VM may take to answer `docker info` during a claim. A stopped VM
 * normally greets docker in 2–6 s; one still silent at the deadline is abandoned so reconcile
 * refills the pool and the job claims another, instead of the claim waiting on a dead VM.
 */
export const CLAIM_DOCKER_TIMEOUT_MS = 10_000;
/** How many pool VMs one queued job may try before falling back to a cold create. */
export const MAX_CLAIM_ATTEMPTS = 2;

export type ClaimProbe = 'ready' | 'wait' | 'give-up';

/** Decides one `docker info` probe during a claim: ready, keep waiting, or abandon this VM. */
export function claimProbe(input: {
  ready: boolean;
  elapsedMs: number;
  timeoutMs?: number;
}): ClaimProbe {
  if (input.ready) return 'ready';
  return input.elapsedMs >= (input.timeoutMs ?? CLAIM_DOCKER_TIMEOUT_MS) ? 'give-up' : 'wait';
}

/** A running unclaimed pool VM older than this is a stuck boot and is replaced. */
export const POOL_STUCK_BOOT_MS = 10 * 60 * 1000;
/** A stopped pool VM older than this is replaced, to pick up security updates. */
export const POOL_STALE_STOPPED_MS = 7 * 24 * 60 * 60 * 1000;

export type PoolDeleteReason = 'image-changed' | 'max-lifetime' | 'stuck-booting' | 'stale-stopped';

/**
 * Pool VMs to delete. A VM built from another image is replaced at once. A claimed VM is a running
 * job, deleted only at the max lifetime. An unclaimed running VM past the stuck-boot window is
 * replaced. A stopped VM is never reaped for lack of a runner; it is replaced only when stale.
 */
export function decidePoolDelete(input: {
  vms: readonly PoolVm[];
  image: string;
  now: number;
  maxLifetimeMs: number;
}): Array<{ name: string; reason: PoolDeleteReason }> {
  const deletes: Array<{ name: string; reason: PoolDeleteReason }> = [];
  for (const vm of input.vms) {
    const age = input.now - vm.createdAt;
    if (vm.image !== input.image) {
      deletes.push({ name: vm.name, reason: 'image-changed' });
    } else if (vm.claimed && vm.status === 'running' && age > input.maxLifetimeMs) {
      deletes.push({ name: vm.name, reason: 'max-lifetime' });
    } else if (!vm.claimed && vm.status === 'running' && age > POOL_STUCK_BOOT_MS) {
      deletes.push({ name: vm.name, reason: 'stuck-booting' });
    } else if (!vm.claimed && vm.status === 'stopped' && age > POOL_STALE_STOPPED_MS) {
      deletes.push({ name: vm.name, reason: 'stale-stopped' });
    }
  }
  return deletes;
}

/** The oldest available VM for a job's canonical label and image, or null. Oldest first, so the
 *  pool drains evenly and the stalest VM is used before it ages out. */
export function pickClaimable(input: {
  vms: readonly PoolVm[];
  label: string;
  image: string;
  exclude: ReadonlySet<string>;
}): PoolVm | null {
  const candidates = input.vms
    .filter((vm) => isAvailable(vm, input.label, input.image) && !input.exclude.has(vm.name))
    .sort((a, b) => a.createdAt - b.createdAt);
  return candidates[0] ?? null;
}

/** Job ids a claimed pool VM is already running, so adoption does not start the same job twice. */
export function claimedJobIds(vms: readonly PoolVm[]): number[] {
  return vms.flatMap((vm) => (vm.claimed && vm.jobId !== null ? [vm.jobId] : []));
}
