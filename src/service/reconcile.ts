import type { Agent37Port, Agent37Vm } from '../agent37/client';
import {
  decideAdopt,
  decideReap,
  MAX_LIFETIME_MS,
  NO_RUNNER_GRACE_MS,
  type QueuedMatch,
  type RunnerInfo,
  runnerStateFor,
  type VmRunner,
  type VmSupply,
} from '../core/decide';
import { parseRunsOn, runboxLabel } from '../core/label';
import {
  claimedJobIds,
  decidePoolDelete,
  decideRefill,
  decideStop,
  type PoolVm,
} from '../core/pool';
import { ownedVms } from '../core/scope';
import { chooseVmType } from '../core/vm-type';
import type { GithubJob } from '../github/app';
import { type ControllerSettings, type QueuedResult, RUNBOX_VM_PREFIX } from './on-workflow-job';
import { isPoolVm, newPoolVmName, toPoolVm } from './pool';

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

    const vms = ownedVms(
      await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX }),
      deps.settings.appId,
    );
    const poolVmsRaw = vms.filter(isPoolVm);
    const jobVms = vms.filter((vm) => !isPoolVm(vm));

    // Refill and drain the pool, then reap and adopt the job VMs only; pool VMs have their own life.
    const runningCount = vms.filter((vm) => vm.status !== 'stopped').length;
    const deletedPoolIds = await maintainPool(deps, poolVmsRaw, runningCount, now, summary);

    const runnersByRepo = await listRunnersByRepo(deps, jobVms, summary);
    const reaped = await reapVms(deps, jobVms, runnersByRepo, now, summary);
    const liveVms = jobVms.filter((vm) => !reaped.has(vm.id));
    const supply = buildSupply(liveVms, runnersByRepo, now);
    const claimedIds = claimedJobIds(
      poolVmsRaw.filter((vm) => !deletedPoolIds.has(vm.id)).map(toPoolVm),
    );
    const liveVmNames = [
      ...liveVms.map((vm) => vm.name),
      ...claimedIds.map((id) => `runbox-${id}`),
    ];

    for (const installationId of installations) {
      try {
        await adoptQueuedJobs(deps, installationId, supply, liveVmNames, summary);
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

/**
 * Keeps the warm pool stocked and drained: stop the booted VMs, delete image-changed or stale ones,
 * and create the missing ones up to the running-VM headroom. Returns the ids it deleted.
 */
async function maintainPool(
  deps: ReconcileDeps,
  poolRaw: Agent37Vm[],
  runningCount: number,
  now: number,
  summary: ReconcileSummary,
): Promise<Set<string>> {
  const deleted = new Set<string>();
  const poolVms: PoolVm[] = poolRaw.map(toPoolVm);

  const readyNames = new Set<string>();
  for (const vm of poolVms) {
    if (vm.status !== 'running' || vm.claimed) continue;
    try {
      const result = await deps.agent37.exec(vm.id, 'docker info --format {{.ServerVersion}}');
      if (result.exitCode === 0) readyNames.add(vm.name);
    } catch {
      // Not ready yet; the next tick checks again.
    }
  }
  for (const name of decideStop({ vms: poolVms, readyNames, now, minAgeMs: 30_000 })) {
    const vm = poolVms.find((candidate) => candidate.name === name);
    if (vm === undefined) continue;
    try {
      await deps.agent37.stopVm(vm.id);
    } catch (error) {
      summary.errors.push(`stop pool ${name}: ${(error as Error).message}`);
    }
  }

  for (const { name, reason } of decidePoolDelete({
    vms: poolVms,
    image: deps.settings.image,
    now,
    maxLifetimeMs: MAX_LIFETIME_MS,
  })) {
    const vm = poolVms.find((candidate) => candidate.name === name);
    if (vm === undefined) continue;
    // A claim made without a metadata write is still real: never delete a VM that holds a claim.
    if (reason === 'stuck-booting') {
      try {
        if ((await deps.agent37.exec(vm.id, 'test -d /root/.runbox-claim')).exitCode === 0)
          continue;
      } catch {
        continue;
      }
    }
    try {
      await deps.agent37.deleteVm(vm.id);
      deleted.add(vm.id);
      summary.deleted.push({ vmName: name, reason: `pool-${reason}` });
    } catch (error) {
      summary.errors.push(`delete pool ${name}: ${(error as Error).message}`);
    }
  }

  const remaining = poolVms.filter((vm) => !deleted.has(vm.id));
  const creates = decideRefill({
    entries: deps.settings.pool,
    vms: remaining,
    image: deps.settings.image,
    runningCount,
    maxVms: deps.settings.maxVms,
  });
  for (const { label, spec } of creates) {
    const name = newPoolVmName();
    const vmType = chooseVmType({ share: deps.settings.perfShare, random: Math.random });
    try {
      await deps.agent37.createVm({
        name,
        spec,
        type: vmType,
        env: { RUNBOX_VM_TYPE: vmType },
        metadata: {
          runbox: '1',
          app_id: String(deps.settings.appId),
          pool: '1',
          label,
          image: deps.settings.image,
          state: 'booting',
          vm_type: vmType,
        },
        idempotencyKey: name,
      });
    } catch (error) {
      summary.errors.push(`create pool ${name}: ${(error as Error).message}`);
    }
  }
  return deleted;
}

function buildSupply(vms: Agent37Vm[], runnersByRepo: RunnersByRepo, now: number): VmSupply[] {
  const supply: VmSupply[] = [];
  for (const vm of vms) {
    const repo = vm.metadata?.repo;
    const label = vm.metadata?.label;
    if (repo === undefined || label === undefined) continue;
    const state = runnerStateFor({ vmName: vm.name, runners: runnersFor(vm, runnersByRepo) });
    const age = now - vm.createdAt;
    const available =
      state.kind === 'idle' || (state.kind === 'absent' && age <= NO_RUNNER_GRACE_MS);
    supply.push({ repo, label, name: vm.name, available });
  }
  return supply;
}

async function adoptQueuedJobs(
  deps: ReconcileDeps,
  installationId: number,
  supply: VmSupply[],
  liveVmNames: string[],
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

  for (const id of decideAdopt({ queued: matches, supply, liveVmNames })) {
    const job = byId.get(id);
    if (job === undefined) continue;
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
