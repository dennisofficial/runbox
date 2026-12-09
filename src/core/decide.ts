import { parseRunsOn, type RunnerSpec } from './label';

/** Pure decisions for the controller. No I/O, no clock: the caller passes everything in. */

export type InstallationSettings = {
  enabled: boolean;
  maxVms: number;
  allowPublicRepos: boolean;
  agent37Key: string | null;
};

export type QueuedJob = {
  id: number;
  labels: string[];
};

export type QueuedDecision =
  | { kind: 'start'; spec: RunnerSpec }
  | {
      kind: 'skip';
      reason:
        | 'no-label'
        | 'public-repo-blocked'
        | 'max-vms'
        | 'no-agent37-key'
        | 'installation-disabled';
    };

export function decideQueued(input: {
  job: QueuedJob;
  installation: InstallationSettings | null;
  runningVmCount: number;
  repoIsPublic: boolean;
}): QueuedDecision {
  const spec = parseRunsOn(input.job.labels);
  if (spec === null) return { kind: 'skip', reason: 'no-label' };

  const installation = input.installation;
  if (installation === null || !installation.enabled) {
    return { kind: 'skip', reason: 'installation-disabled' };
  }
  if (installation.agent37Key === null || installation.agent37Key === '') {
    return { kind: 'skip', reason: 'no-agent37-key' };
  }
  if (input.repoIsPublic && !installation.allowPublicRepos) {
    return { kind: 'skip', reason: 'public-repo-blocked' };
  }
  if (input.runningVmCount >= installation.maxVms) {
    return { kind: 'skip', reason: 'max-vms' };
  }
  return { kind: 'start', spec };
}

export type Vm = {
  id: string;
  name: string;
  createdAt: number;
  /** Epoch ms when a GitHub runner first showed as online on the VM, or null. */
  runnerAttachedAt: number | null;
};

export type JobState = {
  vmName: string;
  status: 'starting' | 'running' | 'completed' | 'skipped';
};

export const MAX_LIFETIME_MS = 6 * 60 * 60 * 1000;
export const NO_RUNNER_GRACE_MS = 10 * 60 * 1000;

export type ReapDecision = {
  vm: Vm;
  reason: 'job-completed' | 'job-missing' | 'max-lifetime' | 'no-runner';
};

export function decideReap(input: { vms: Vm[]; jobs: JobState[]; now: number }): ReapDecision[] {
  const byVmName = new Map(input.jobs.map((job) => [job.vmName, job]));
  const decisions: ReapDecision[] = [];

  for (const vm of input.vms) {
    const job = byVmName.get(vm.name);
    if (job?.status === 'completed') {
      decisions.push({ vm, reason: 'job-completed' });
      continue;
    }
    if (job === undefined) {
      decisions.push({ vm, reason: 'job-missing' });
      continue;
    }
    if (input.now - vm.createdAt > MAX_LIFETIME_MS) {
      decisions.push({ vm, reason: 'max-lifetime' });
      continue;
    }
    if (vm.runnerAttachedAt === null && input.now - vm.createdAt > NO_RUNNER_GRACE_MS) {
      decisions.push({ vm, reason: 'no-runner' });
    }
  }
  return decisions;
}
