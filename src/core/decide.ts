import { parseRunsOn, type RunnerSpec } from './label';

/** Pure decisions for the controller. No I/O, no clock: the caller passes everything in. */

export type QueuedJob = {
  id: number;
  labels: string[];
};

export type QueuedDecision =
  | { kind: 'start'; spec: RunnerSpec }
  | { kind: 'skip'; reason: 'fork' | 'no-label' | 'public-repo-blocked' | MaxVmsReason };

/** Which limit a job waits for: the deployment's, or the one of its own repo. */
export type MaxVmsReason = 'max-vms' | 'repo-max-vms';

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
  /** The limit of this job's repo; Infinity when it has none. */
  repoMaxVms: number;
  repoRunningVmCount: number;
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
  if (input.repoRunningVmCount >= input.repoMaxVms) {
    return { kind: 'skip', reason: 'repo-max-vms' };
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

/**
 * A runbox VM and whether it can take a queued job now (idle runner, or still booting).
 * `jobId` is the job the VM was created for, from its metadata or its name, or null when neither
 * yields one. `booting` means no runner has registered yet: GitHub hands a JIT runner to any
 * matching queued job, so such a VM can only serve the job it was created for.
 */
export type VmSupply = {
  repo: string;
  label: string;
  name: string;
  available: boolean;
  jobId: number | null;
  booting: boolean;
};

/**
 * Adoption keeps supply in step with demand. For each repo and label, start a VM only for the
 * queued jobs not covered by the VMs already in flight, so a backlog does not create one VM per
 * job. A booting VM (no runner yet) covers only the job it was created for: a JIT runner is not
 * bound to its job, so it can be consumed by any matching queued job and must not count as general
 * supply. An idle registered runner can take any queued job in its group.
 *
 * A queued job is skipped only when a live VM *for that job* (`jobId === job.id`) is available for
 * it. A live VM named for it that is busy running another job does not count: GitHub gave that
 * job's runner away, and this is the backstop when the in_progress webhook that starts a fresh VM
 * never arrived.
 */
export function decideAdopt(input: { queued: QueuedMatch[]; supply: VmSupply[] }): number[] {
  type Group = {
    jobs: QueuedMatch[];
    bootingJobIds: Set<number>;
    idle: number;
    availableJobIds: Set<number>;
  };
  const groups = new Map<string, Group>();
  const groupFor = (key: string): Group => {
    const existing = groups.get(key);
    if (existing !== undefined) return existing;
    const created: Group = {
      jobs: [],
      bootingJobIds: new Set(),
      idle: 0,
      availableJobIds: new Set(),
    };
    groups.set(key, created);
    return created;
  };

  for (const job of input.queued) {
    groupFor(`${job.repo}\n${job.label}`).jobs.push(job);
  }
  for (const vm of input.supply) {
    if (!vm.available) continue;
    const group = groupFor(`${vm.repo}\n${vm.label}`);
    if (vm.jobId !== null) group.availableJobIds.add(vm.jobId);
    if (vm.booting) {
      if (vm.jobId !== null) group.bootingJobIds.add(vm.jobId);
    } else {
      group.idle += 1;
    }
  }

  const toStart: number[] = [];
  for (const group of groups.values()) {
    if (group.jobs.length === 0) continue;
    // A booting VM covers only its own job; the idle runners then cover any remaining job.
    const bootingCovered = group.jobs.filter((job) => group.bootingJobIds.has(job.id)).length;
    const remaining = group.jobs.length - bootingCovered;
    const covered = bootingCovered + Math.min(group.idle, remaining);
    const deficit = Math.max(0, group.jobs.length - covered);
    if (deficit === 0) continue;
    const needVm = group.jobs.filter((job) => !group.availableJobIds.has(job.id));
    for (const job of needVm.slice(0, deficit)) toStart.push(job.id);
  }
  // Keep the caller's oldest-first order across groups, so a cap on free slots starts the oldest.
  const position = new Map(input.queued.map((job, index) => [job.id, index]));
  return toStart.sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));
}

/**
 * Adoption within the free VM slots (`maxVms` minus the live VMs) and the free slots of each repo.
 * Starts the oldest uncovered jobs that fit, and passes over a job whose repo is full, so one busy
 * repo does not hold up the others. `waiting` counts the uncovered jobs that must wait for a slot.
 */
export function planAdopt(input: {
  queued: QueuedMatch[];
  supply: VmSupply[];
  freeSlots: number;
  repoFreeSlots(repo: string): number;
}): { start: number[]; waiting: number } {
  const uncovered = decideAdopt({ queued: input.queued, supply: input.supply });
  const repoOf = new Map(input.queued.map((job) => [job.id, job.repo]));
  const startedByRepo = new Map<string, number>();
  const start: number[] = [];
  for (const id of uncovered) {
    if (start.length >= input.freeSlots) break;
    const repo = repoOf.get(id) ?? '';
    const started = startedByRepo.get(repo) ?? 0;
    if (started >= input.repoFreeSlots(repo)) continue;
    startedByRepo.set(repo, started + 1);
    start.push(id);
  }
  return { start, waiting: uncovered.length - start.length };
}
