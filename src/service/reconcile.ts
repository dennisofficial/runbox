import pMap from 'p-map';
import type { Agent37Vm } from '../agent37/client';
import { decideReap, runnerStateFor, type VmRunner } from '../core/decide';
import {
  type AdoptDeps,
  adoptQueued,
  type Fleet,
  IO_CONCURRENCY,
  readFleet,
  runnersFor,
} from './adopt';

/** Cron orchestration: reap VMs by their runner state, then adopt lost or deferred queued jobs. */

/**
 * Adopt passes in one cron run while jobs wait for a free VM slot: about every 15 seconds, at
 * most 4. A capacity deferral is not repeated: each start registers a new JIT runner.
 */
export const ADOPT_PASSES = 4;
export const ADOPT_INTERVAL_MS = 15_000;
/** No new pass starts after this, so one run ends before the next minute's cron. */
const ADOPT_WINDOW_MS = 45_000;

export type ReconcileDeps = AdoptDeps & {
  github: AdoptDeps['github'] & {
    listInstallations(): Promise<number[]>;
    deleteRunner(input: {
      installationId: number;
      owner: string;
      repo: string;
      runnerId: number;
    }): Promise<void>;
  };
  now(): number;
  sleep(ms: number): Promise<void>;
};

export type ReconcileSummary = {
  installations: number;
  deleted: Array<{ vmName: string; reason: string }>;
  started: number;
  /** Adopt passes this run made; more than one means jobs waited for a slot. */
  passes: number;
  errors: string[];
};

export function createReconcile(deps: ReconcileDeps) {
  return async function reconcile(now: number): Promise<ReconcileSummary> {
    const startedAt = deps.now();
    const summary: ReconcileSummary = {
      installations: 0,
      deleted: [],
      started: 0,
      passes: 0,
      errors: [],
    };
    const installations = await deps.github.listInstallations();
    summary.installations = installations.length;

    const fleet = await readFleet(deps, summary.errors);
    const reaped = await reapVms(deps, fleet, now, summary);
    let passStartedAt = deps.now();
    let pass = await adoptPass(now, reaped);

    while (pass.waiting > 0 && summary.passes < ADOPT_PASSES) {
      await deps.sleep(Math.max(0, ADOPT_INTERVAL_MS - (deps.now() - passStartedAt)));
      if (deps.now() - startedAt > ADOPT_WINDOW_MS) break;
      passStartedAt = deps.now();
      pass = await adoptPass(passStartedAt, reaped);
    }
    return summary;

    async function adoptPass(at: number, exclude: ReadonlySet<string>) {
      const result = await adoptQueued(deps, { installations, now: at, exclude });
      summary.passes += 1;
      summary.started += result.started;
      summary.errors.push(...result.errors);
      return result;
    }
  };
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
  fleet: Fleet,
  now: number,
  summary: ReconcileSummary,
): Promise<Set<string>> {
  const reaped = new Set<string>();
  if (fleet.vms.length === 0) return reaped;
  const byId = new Map(fleet.vms.map((vm) => [vm.id, vm]));

  const entries: VmRunner[] = fleet.vms.map((vm) => ({
    vm: { id: vm.id, name: vm.name, createdAt: vm.createdAt },
    runner: runnerStateFor({ vmName: vm.name, runners: runnersFor(vm, fleet.runnersByRepo) }),
  }));

  await pMap(
    decideReap({ vms: entries, now }),
    async (decision) => {
      const source = byId.get(decision.vm.id);
      if (decision.runnerId !== null && source !== undefined) {
        try {
          await deleteRunnerFor(deps, source, decision.runnerId);
        } catch (error) {
          // GitHub refuses to delete a runner that just took a job: that VM is busy now.
          summary.errors.push(`delete runner ${decision.vm.name}: ${(error as Error).message}`);
          return;
        }
      }
      try {
        await deps.agent37.deleteVm(decision.vm.id);
        reaped.add(decision.vm.id);
        summary.deleted.push({ vmName: decision.vm.name, reason: decision.reason });
      } catch (error) {
        summary.errors.push(`delete ${decision.vm.name}: ${(error as Error).message}`);
      }
    },
    { concurrency: IO_CONCURRENCY },
  );
  return reaped;
}
