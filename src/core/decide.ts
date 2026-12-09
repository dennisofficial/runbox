import { parseRunsOn, type RunnerSpec } from './label';

/** Pure decisions for the controller. No I/O, no clock: the caller passes everything in. */

export type QueuedJob = {
  id: number;
  labels: string[];
};

export type QueuedDecision =
  | { kind: 'start'; spec: RunnerSpec }
  | { kind: 'skip'; reason: 'no-label' | 'public-repo-blocked' | 'max-vms' };

export function decideQueued(input: {
  job: QueuedJob;
  maxVms: number;
  allowPublicRepos: boolean;
  runningVmCount: number;
  repoIsPublic: boolean;
}): QueuedDecision {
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

/** Job state comes from GitHub. `unknown` means the VM metadata had no usable job reference. */
export type JobLifecycle = 'queued' | 'in_progress' | 'completed' | 'missing' | 'unknown';

export type VmWithJob = {
  vm: Vm;
  job: JobLifecycle;
};

export const MAX_LIFETIME_MS = 6 * 60 * 60 * 1000;
export const NO_RUNNER_GRACE_MS = 10 * 60 * 1000;

export type ReapReason = 'job-completed' | 'job-missing' | 'max-lifetime' | 'no-runner';

export type ReapDecision = {
  vm: Vm;
  reason: ReapReason;
};

/**
 * A VM is reaped when its job completed, its job is missing, it is older than six hours, or the
 * job is still queued ten minutes after the VM was created (no runner picked it up).
 */
export function decideReap(input: { vms: VmWithJob[]; now: number }): ReapDecision[] {
  const decisions: ReapDecision[] = [];
  for (const { vm, job } of input.vms) {
    if (job === 'completed') {
      decisions.push({ vm, reason: 'job-completed' });
      continue;
    }
    if (job === 'missing') {
      decisions.push({ vm, reason: 'job-missing' });
      continue;
    }
    if (input.now - vm.createdAt > MAX_LIFETIME_MS) {
      decisions.push({ vm, reason: 'max-lifetime' });
      continue;
    }
    if (job === 'queued' && input.now - vm.createdAt > NO_RUNNER_GRACE_MS) {
      decisions.push({ vm, reason: 'no-runner' });
    }
  }
  return decisions;
}
