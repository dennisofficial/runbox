import type { Agent37Port, Agent37Vm } from '../agent37/client';
import {
  decideAdopt,
  decideReap,
  NO_RUNNER_GRACE_MS,
  type QueuedMatch,
  type RunnerInfo,
  runnerStateFor,
  type VmRunner,
  type VmSupply,
} from '../core/decide';
import { parseRunsOn, runboxLabel } from '../core/label';
import { ownedVms } from '../core/scope';
import type { GithubJob } from '../github/app';
import {
  type ControllerSettings,
  jobIdFromVmName,
  type QueuedResult,
  RUNBOX_VM_PREFIX,
  vmNameFor,
} from './on-workflow-job';

/** Cron orchestration: reap VMs by their runner state, then adopt lost queued jobs. */

type RunnersByRepo = Map<string, Map<string, RunnerInfo> | null>;

export type ReconcileDeps = {
  github: {
    listInstallations(): Promise<number[]>;
    listQueuedJobs(input: { installationId: number }): Promise<GithubJob[]>;
    listRunners(input: {
      installationId: number;
      owner: string;
      repo: string;
    }): Promise<Array<{ id: number; name: string; busy: boolean }>>;
    deleteRunner(input: {
      installationId: number;
      owner: string;
      repo: string;
      runnerId: number;
    }): Promise<void>;
  };
  agent37: Agent37Port;
  settings: ControllerSettings;
  startQueued(
    installationId: number,
    job: {
      id: number;
      labels: string[];
      repo: string;
      repoIsPublic: boolean;
      runId: number;
      /** A unique VM name for an adopted VM, so it never collides with a busy trigger VM. */
      vmName: string;
    },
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

    const vms = ownedVms(
      await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX }),
      deps.settings.appId,
    );

    const runnersByRepo = await listRunnersByRepo(deps, vms, summary);
    const reaped = await reapVms(deps, vms, runnersByRepo, now, summary);
    const liveVms = vms.filter((vm) => !reaped.has(vm.id));
    const supply = buildSupply(liveVms, runnersByRepo, now);

    for (const installationId of installations) {
      try {
        await adoptQueuedJobs(deps, installationId, supply, summary);
      } catch (error) {
        summary.errors.push(`installation ${installationId}: ${(error as Error).message}`);
      }
    }
    return summary;
  };
}

const runnersFor = (vm: Agent37Vm, byRepo: RunnersByRepo): Map<string, RunnerInfo> | null => {
  const repo = vm.metadata?.repo;
  if (repo === undefined) return null;
  return byRepo.get(repo) ?? null;
};

/** Fetches each repo's runner list once. A failed fetch is `null`, so its VMs are left alone. */
async function listRunnersByRepo(
  deps: ReconcileDeps,
  vms: Agent37Vm[],
  summary: ReconcileSummary,
): Promise<RunnersByRepo> {
  const byRepo: RunnersByRepo = new Map();
  for (const vm of vms) {
    const repo = vm.metadata?.repo;
    if (repo === undefined || byRepo.has(repo)) continue;
    const installationId = Number(vm.metadata?.installation_id);
    const [owner, repoName] = repo.split('/');
    if (!owner || !repoName || !Number.isInteger(installationId)) {
      byRepo.set(repo, null);
      continue;
    }
    try {
      const runners = await deps.github.listRunners({ installationId, owner, repo: repoName });
      byRepo.set(
        repo,
        new Map(runners.map((runner) => [runner.name, { id: runner.id, busy: runner.busy }])),
      );
    } catch (error) {
      summary.errors.push(`runners ${repo}: ${(error as Error).message}`);
      byRepo.set(repo, null);
    }
  }
  return byRepo;
}

async function deleteRunnerFor(
  deps: ReconcileDeps,
  vm: Agent37Vm,
  runnerId: number,
): Promise<void> {
  const [owner, repoName] = (vm.metadata?.repo ?? '').split('/');
  const installationId = Number(vm.metadata?.installation_id);
  if (!owner || !repoName || !Number.isInteger(installationId)) return;
  await deps.github.deleteRunner({ installationId, owner, repo: repoName, runnerId });
}

async function reapVms(
  deps: ReconcileDeps,
  vms: Agent37Vm[],
  runnersByRepo: RunnersByRepo,
  now: number,
  summary: ReconcileSummary,
): Promise<Set<string>> {
  const reaped = new Set<string>();
  if (vms.length === 0) return reaped;
  const byId = new Map(vms.map((vm) => [vm.id, vm]));

  const entries: VmRunner[] = vms.map((vm) => ({
    vm: { id: vm.id, name: vm.name, createdAt: vm.createdAt },
    runner: runnerStateFor({ vmName: vm.name, runners: runnersFor(vm, runnersByRepo) }),
  }));

  for (const decision of decideReap({ vms: entries, now })) {
    const source = byId.get(decision.vm.id);
    if (decision.runnerId !== null && source !== undefined) {
      try {
        await deleteRunnerFor(deps, source, decision.runnerId);
      } catch (error) {
        // GitHub refuses to delete a runner that just took a job: that VM is busy now.
        summary.errors.push(`delete runner ${decision.vm.name}: ${(error as Error).message}`);
        continue;
      }
    }
    try {
      await deps.agent37.deleteVm(decision.vm.id);
      reaped.add(decision.vm.id);
      summary.deleted.push({ vmName: decision.vm.name, reason: decision.reason });
    } catch (error) {
      summary.errors.push(`delete ${decision.vm.name}: ${(error as Error).message}`);
    }
  }
  return reaped;
}

function buildSupply(vms: Agent37Vm[], runnersByRepo: RunnersByRepo, now: number): VmSupply[] {
  const supply: VmSupply[] = [];
  for (const vm of vms) {
    const repo = vm.metadata?.repo;
    const label = vm.metadata?.label;
    if (repo === undefined || label === undefined) continue;
    const state = runnerStateFor({ vmName: vm.name, runners: runnersFor(vm, runnersByRepo) });
    const age = now - vm.createdAt;
    // No runner yet: still booting. It only covers its own job until a runner registers.
    const booting = state.kind === 'absent';
    const available = state.kind === 'idle' || (booting && age <= NO_RUNNER_GRACE_MS);
    supply.push({ repo, label, name: vm.name, available, jobId: jobIdOf(vm), booting });
  }
  return supply;
}

/** The job a VM was made for: from its metadata, else parsed from its `runbox-<id>[-<suffix>]` name. */
const jobIdOf = (vm: Agent37Vm): number | null => {
  const raw = vm.metadata?.job_id;
  if (raw !== undefined && Number.isInteger(Number(raw))) return Number(raw);
  return jobIdFromVmName(vm.name);
};

/** A fresh suffix so an adopted VM never collides with the busy trigger VM named for its job. */
const adoptSuffix = (): string => crypto.randomUUID().replaceAll('-', '').slice(0, 8);

async function adoptQueuedJobs(
  deps: ReconcileDeps,
  installationId: number,
  supply: VmSupply[],
  summary: ReconcileSummary,
): Promise<void> {
  const queued = await deps.github.listQueuedJobs({ installationId });
  // Oldest first: a deferred job keeps its place as capacity frees over the next minutes.
  const ordered = [...queued].sort((a, b) => a.createdAt - b.createdAt);
  const matches: QueuedMatch[] = [];
  const byId = new Map<number, GithubJob>();
  for (const job of ordered) {
    if (parseRunsOn(job.labels) === null) continue;
    const label = runboxLabel(job.labels);
    if (label === null) continue;
    matches.push({ id: job.id, repo: `${job.owner}/${job.repo}`, label });
    byId.set(job.id, job);
  }

  for (const id of decideAdopt({ queued: matches, supply })) {
    const job = byId.get(id);
    if (job === undefined) continue;
    try {
      const result = await deps.startQueued(installationId, {
        id: job.id,
        labels: job.labels,
        repo: `${job.owner}/${job.repo}`,
        repoIsPublic: job.repoIsPublic,
        runId: job.runId,
        vmName: vmNameFor(job.id, adoptSuffix()),
      });
      if (result.kind === 'started') summary.started += 1;
    } catch (error) {
      summary.errors.push(`start ${job.id}: ${(error as Error).message}`);
    }
  }
}
