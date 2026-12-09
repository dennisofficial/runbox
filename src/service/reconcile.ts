import type { Agent37Port } from '../agent37/client';
import { decideReap, type JobState, type Vm } from '../core/decide';
import type { GithubJob } from '../github/app';
import type { ControllerDeps, InstallationRecord, JobRecord } from './on-workflow-job';

/** Cron orchestration: delete VMs whose job ended or went stale, then adopt lost queued jobs. */

export type ReconcileDeps = ControllerDeps & {
  github: ControllerDeps['github'] & {
    listQueuedJobs(input: { installationId: number }): Promise<GithubJob[]>;
  };
  store: ControllerDeps['store'] & {
    listInstallations(): Promise<InstallationRecord[]>;
    listJobsByVmNames(installationId: number, vmNames: string[]): Promise<JobRecord[]>;
    countRunningVms(installationId: number): Promise<number>;
  };
  startQueued(
    installation: InstallationRecord,
    job: { id: number; labels: string[]; repo: string; repoIsPublic: boolean },
  ): Promise<unknown>;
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
    const installations = await deps.store.listInstallations();
    summary.installations = installations.length;

    for (const installation of installations) {
      try {
        const agent37 = deps.agent37For(installation);
        await reapInstallation(deps, installation, agent37, now, summary);
        await adoptQueuedJobs(deps, installation, summary);
      } catch (error) {
        summary.errors.push(`installation ${installation.id}: ${(error as Error).message}`);
      }
    }
    return summary;
  };
}

async function reapInstallation(
  deps: ReconcileDeps,
  installation: InstallationRecord,
  agent37: Agent37Port,
  now: number,
  summary: ReconcileSummary,
): Promise<void> {
  const vms = await agent37.listVms({ prefix: 'ci-' });
  if (vms.length === 0) return;
  const records = await deps.store.listJobsByVmNames(
    installation.id,
    vms.map((vm) => vm.name),
  );
  const jobs: JobState[] = records.map((record) => ({
    vmName: record.vmName,
    status: record.status,
  }));
  const asVm: Vm[] = vms.map((vm) => ({
    id: vm.id,
    name: vm.name,
    createdAt: vm.createdAt,
    runnerAttachedAt: null,
  }));

  for (const decision of decideReap({ vms: asVm, jobs, now })) {
    try {
      await agent37.deleteVm(decision.vm.id);
      summary.deleted.push({ vmName: decision.vm.name, reason: decision.reason });
    } catch (error) {
      summary.errors.push(`delete ${decision.vm.name}: ${(error as Error).message}`);
    }
  }
}

async function adoptQueuedJobs(
  deps: ReconcileDeps,
  installation: InstallationRecord,
  summary: ReconcileSummary,
): Promise<void> {
  const queued = await deps.github.listQueuedJobs({ installationId: installation.id });
  if (queued.length === 0) return;
  const existing = await deps.store.countRunningVms(installation.id);
  let running = existing;
  for (const job of queued) {
    const record = await deps.store.getJob(job.id);
    if (record !== null && record.status !== 'skipped') continue;
    if (running >= installation.maxVms) break;
    try {
      await deps.startQueued(installation, {
        id: job.id,
        labels: job.labels,
        repo: `${job.owner}/${job.repo}`,
        repoIsPublic: job.repoIsPublic,
      });
      running += 1;
      summary.started += 1;
    } catch (error) {
      summary.errors.push(`start ${job.id}: ${(error as Error).message}`);
    }
  }
}
