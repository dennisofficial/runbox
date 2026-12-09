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
    job: { id: number; labels: string[]; repo: string; repoIsPublic: boolean; runId: number },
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

    try {
      await reapVms(deps, now, summary);
    } catch (error) {
      summary.errors.push(`reap: ${(error as Error).message}`);
    }

    for (const installationId of installations) {
      try {
        await adoptQueuedJobs(deps, installationId, summary);
      } catch (error) {
        summary.errors.push(`installation ${installationId}: ${(error as Error).message}`);
      }
    }
    return summary;
  };
}

// A token of another installation gets a 404 ("missing"), which would reap a live VM.
async function jobLifecycle(deps: ReconcileDeps, vm: Agent37Vm): Promise<JobLifecycle> {
  const jobId = Number(vm.metadata?.job_id);
  const installationId = Number(vm.metadata?.installation_id);
  const [owner, repoName] = (vm.metadata?.repo ?? '').split('/');
  if (!Number.isInteger(jobId) || !Number.isInteger(installationId)) return 'unknown';
  if (!owner || !repoName) return 'unknown';
  return deps.github.getJobStatus({ installationId, owner, repo: repoName, jobId });
}

async function reapVms(deps: ReconcileDeps, now: number, summary: ReconcileSummary): Promise<void> {
  const vms = await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX });
  if (vms.length === 0) return;

  const withJobs: VmWithJob[] = [];
  for (const vm of vms) {
    withJobs.push({
      vm: { id: vm.id, name: vm.name, createdAt: vm.createdAt },
      job: await jobLifecycle(deps, vm),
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
        runId: job.runId,
      });
      if (result.kind === 'started') summary.started += 1;
    } catch (error) {
      summary.errors.push(`start ${job.id}: ${(error as Error).message}`);
    }
  }
}
