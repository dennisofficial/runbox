import type { Agent37Port, Agent37Vm } from '../agent37/client';
import { decideReap, type JobLifecycle, type VmWithJob } from '../core/decide';
import type { GithubJob } from '../github/app';
import { type ControllerSettings, type QueuedResult, RUNBOX_VM_PREFIX } from './on-workflow-job';

/** Cron orchestration: delete VMs whose job ended or went stale, then adopt lost queued jobs. */

export type ReconcileDeps = {
  github: {
    listInstallations(): Promise<number[]>;
    listQueuedJobs(input: { installationId: number }): Promise<GithubJob[]>;
    getJobStatus(input: {
      installationId: number;
      owner: string;
      repo: string;
      jobId: number;
    }): Promise<JobLifecycle>;
  };
  agent37: Agent37Port;
  settings: ControllerSettings;
  startQueued(
    installationId: number,
    job: { id: number; labels: string[]; repo: string; repoIsPublic: boolean },
  ): Promise<QueuedResult>;
};

export type ReconcileSummary = {
  installations: number;
  deleted: Array<{ vmName: string; reason: string }>;
  started: number;
  errors: string[];
};

export function createReconcile(deps: ReconcileDeps) {
  return async function reconcile(now: number): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = { installations: 0, deleted: [], started: 0, errors: [] };
    const installations = await deps.github.listInstallations();
    summary.installations = installations.length;

    for (const installationId of installations) {
      try {
        await reapVms(deps, installationId, now, summary);
        await adoptQueuedJobs(deps, installationId, summary);
      } catch (error) {
        summary.errors.push(`installation ${installationId}: ${(error as Error).message}`);
      }
    }
    return summary;
  };
}

async function jobLifecycle(
  deps: ReconcileDeps,
  vm: Agent37Vm,
  installationId: number,
): Promise<JobLifecycle> {
  const jobId = vm.metadata?.job_id;
  const repo = vm.metadata?.repo;
  if (jobId === undefined || repo === undefined) return 'unknown';
  const [owner, repoName] = repo.split('/');
  if (owner === undefined || repoName === undefined) return 'unknown';
  const id = Number(jobId);
  if (!Number.isInteger(id)) return 'unknown';
  return deps.github.getJobStatus({ installationId, owner, repo: repoName, jobId: id });
}

async function reapVms(
  deps: ReconcileDeps,
  installationId: number,
  now: number,
  summary: ReconcileSummary,
): Promise<void> {
  const vms = await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX });
  if (vms.length === 0) return;

  const withJobs: VmWithJob[] = [];
  for (const vm of vms) {
    withJobs.push({
      vm: { id: vm.id, name: vm.name, createdAt: vm.createdAt },
      job: await jobLifecycle(deps, vm, installationId),
    });
  }

  for (const decision of decideReap({ vms: withJobs, now })) {
    try {
      await deps.agent37.deleteVm(decision.vm.id);
      summary.deleted.push({ vmName: decision.vm.name, reason: decision.reason });
    } catch (error) {
      summary.errors.push(`delete ${decision.vm.name}: ${(error as Error).message}`);
    }
  }
}

async function adoptQueuedJobs(
  deps: ReconcileDeps,
  installationId: number,
  summary: ReconcileSummary,
): Promise<void> {
  const queued = await deps.github.listQueuedJobs({ installationId });
  for (const job of queued) {
    try {
      const result = await deps.startQueued(installationId, {
        id: job.id,
        labels: job.labels,
        repo: `${job.owner}/${job.repo}`,
        repoIsPublic: job.repoIsPublic,
      });
      if (result.kind === 'started') summary.started += 1;
    } catch (error) {
      summary.errors.push(`start ${job.id}: ${(error as Error).message}`);
    }
  }
}
