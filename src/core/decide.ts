import { parseRunsOn, type RunnerSpec } from './label';

/** Pure decisions for the controller. No I/O, no clock: the caller passes everything in. */

export type QueuedJob = {
  id: number;
  labels: string[];
};

export type QueuedDecision =
  | { kind: 'start'; spec: RunnerSpec }
  | { kind: 'skip'; reason: 'fork' | 'no-label' | 'public-repo-blocked' | 'max-vms' };

/**
 * A run is from a fork when its head repository is not this repository. GitHub sends a null
 * head_repository for a deleted fork; treat that as a fork too.
 */
export function isForkRun(input: {
  headRepositoryFullName: string | null;
  repoFullName: string;
}): boolean {
  if (input.headRepositoryFullName === null) return true;
  return input.headRepositoryFullName.toLowerCase() !== input.repoFullName.toLowerCase();
}

export function decideQueued(input: {
  job: QueuedJob;
  maxVms: number;
  allowPublicRepos: boolean;
  runningVmCount: number;
  repoIsPublic: boolean;
  runFromFork: boolean;
}): QueuedDecision {
  if (input.runFromFork) return { kind: 'skip', reason: 'fork' };
  const spec = parseRunsOn(input.job.labels);
  if (spec === null) return { kind: 'skip', reason: 'no-label' };
  if (input.repoIsPublic && !input.allowPublicRepos) {
    return { kind: 'skip', reason: 'public-repo-blocked' };
  }
  if (input.runningVmCount >= input.maxVms) {
    return { kind: 'skip', reason: 'max-vms' };
  }
  return { kind: 'start', spec };
}

export type Vm = {
  id: string;
  name: string;
  createdAt: number;
};

/** A registered GitHub runner for a VM's name, reduced to what the reap decision reads. */
export type RunnerInfo = {
  id: number;
  busy: boolean;
};

/** What the repo's runner list says about one VM. `unknown` = the list could not be read. */
export type RunnerState =
  | { kind: 'absent' }
  | { kind: 'idle'; runnerId: number }
  | { kind: 'busy'; runnerId: number }
  | { kind: 'unknown' };

export type VmRunner = {
  vm: Vm;
  runner: RunnerState;
};

export const MAX_LIFETIME_MS = 6 * 60 * 60 * 1000;
export const NO_RUNNER_GRACE_MS = 10 * 60 * 1000;
export const IDLE_GRACE_MS = 15 * 60 * 1000;

export type ReapReason = 'idle' | 'max-lifetime' | 'no-runner';

export type ReapDecision = {
  vm: Vm;
  reason: ReapReason;
  /** The runner to delete before the VM, when a runner is registered. */
  runnerId: number | null;
};

const runnerIdOf = (runner: RunnerState): number | null =>
  runner.kind === 'idle' || runner.kind === 'busy' ? runner.runnerId : null;

/**
 * A VM is reaped when its runner went idle past the grace window (more VMs than jobs), when no
 * runner registered within the grace window (bootstrap failed or the webhook was lost), or past
 * the max lifetime. A busy runner is never reaped except at max lifetime.
 */
export function decideReap(input: { vms: VmRunner[]; now: number }): ReapDecision[] {
  const decisions: ReapDecision[] = [];
  for (const { vm, runner } of input.vms) {
    const age = input.now - vm.createdAt;
    if (age > MAX_LIFETIME_MS) {
      decisions.push({ vm, reason: 'max-lifetime', runnerId: runnerIdOf(runner) });
      continue;
    }
    if (runner.kind === 'absent' && age > NO_RUNNER_GRACE_MS) {
      decisions.push({ vm, reason: 'no-runner', runnerId: null });
      continue;
    }
    if (runner.kind === 'idle' && age > IDLE_GRACE_MS) {
      decisions.push({ vm, reason: 'idle', runnerId: runner.runnerId });
    }
  }
  return decisions;
}

/** Resolves a VM's runner state from its repo's runner list. `null` means the list is unreadable. */
export function runnerStateFor(input: {
  vmName: string;
  runners: Map<string, RunnerInfo> | null;
}): RunnerState {
  if (input.runners === null) return { kind: 'unknown' };
  const runner = input.runners.get(input.vmName);
  if (runner === undefined) return { kind: 'absent' };
  return runner.busy
    ? { kind: 'busy', runnerId: runner.id }
    : { kind: 'idle', runnerId: runner.id };
}

/** A queued job this controller can run, tagged with its repo and its canonical runbox label. */
export type QueuedMatch = {
  id: number;
  repo: string;
  label: string;
};

/** A runbox VM and whether it can take a queued job now (idle runner, or still booting). */
export type VmSupply = {
  repo: string;
  label: string;
  name: string;
  available: boolean;
  /** The queued job whose trigger VM this is, when the VM was created for a queued job. */
  jobId?: number;
};

/**
 * Adoption keeps supply in step with demand. For each repo and label, start a VM only for the
 * deficit of queued jobs over the available VMs (an idle runner, or one still booting within the
 * grace window), so a backlog does not create one VM per job.
 *
 * A job counts as covered only when an available VM carries its id. A busy trigger VM does not
 * cover its job: GitHub may have given that VM to an older job, leaving the job that named it
 * without a VM. Counting by id, not by the VM name, lets the same VM cover the job it actually
 * runs and asks for a fresh VM for the job that lost out.
 */
export function decideAdopt(input: { queued: QueuedMatch[]; supply: VmSupply[] }): number[] {
  const availableByGroup = new Map<string, { count: number; covered: Set<number> }>();
  for (const vm of input.supply) {
    if (!vm.available) continue;
    const key = `${vm.repo}\n${vm.label}`;
    const entry = availableByGroup.get(key) ?? { count: 0, covered: new Set<number>() };
    entry.count += 1;
    if (vm.jobId !== undefined) entry.covered.add(vm.jobId);
    availableByGroup.set(key, entry);
  }

  const groups = new Map<string, QueuedMatch[]>();
  for (const job of input.queued) {
    const key = `${job.repo}\n${job.label}`;
    const list = groups.get(key) ?? [];
    list.push(job);
    groups.set(key, list);
  }

  const toStart: number[] = [];
  for (const [key, jobs] of groups) {
    const supply = availableByGroup.get(key);
    const available = supply?.count ?? 0;
    const deficit = Math.max(0, jobs.length - available);
    if (deficit === 0) continue;
    // Jobs an available VM already covers are not started again; their VM is part of the supply.
    const covered = supply?.covered ?? new Set<number>();
    const candidates = jobs.filter((job) => !covered.has(job.id));
    for (const job of candidates.slice(0, deficit)) toStart.push(job.id);
  }
  return toStart;
}
