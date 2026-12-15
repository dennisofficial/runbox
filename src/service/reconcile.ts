import pMap from 'p-map';
import type { Agent37Vm } from '../agent37/client';
import { decideReap, runnerStateFor, type VmRunner } from '../core/decide';
import { decideScan } from '../core/scan';
import { activity } from './activity';
import {
  type AdoptDeps,
  adoptFromQueued,
  type Fleet,
  IO_CONCURRENCY,
  readFleet,
  readQueued,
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
/**
 * How often a full scan of every installed repo runs as the safety net for a lost webhook. Between
 * full scans, only repos with a live VM or a recent webhook are polled, so idle repos cost nothing.
 */
export const FULL_SCAN_INTERVAL_MS = 15 * 60_000;

/** The last full scan per installation, in this process; a cold start forces one. */
const lastFullScan = new Map<number, number>();

/** Where the last-full-scan times live; the container uses the module default below. */
export type FullScanState = {
  last(installationId: number): number | null;
  mark(installationId: number, now: number): void;
};

/** The process-wide full-scan clock, so a warm instance keeps its 15-minute cadence. */
export const fullScanState: FullScanState = {
  last: (installationId) => lastFullScan.get(installationId) ?? null,
  mark: (installationId, now) => void lastFullScan.set(installationId, now),
};

/** Repos recently active by webhook, for one installation; the container uses the singleton. */
export type ActivitySource = { repos(installationId: number, now: number): string[] };

export type ReconcileDeps = AdoptDeps & {
  github: AdoptDeps['github'] & {
    listInstallations(): Promise<number[]>;
    deleteRunner(input: {
      installationId: number;
      owner: string;
      repo: string;
      runnerId: number;
    }): Promise<void>;
    budget?(): { requests: number; remaining: number | null };
    resetBudget?(): void;
  };
  /** Repos active by webhook; defaults to the process singleton that webhooks feed. */
  activity?: ActivitySource;
  /** Full-scan cadence; when absent every pass does a full scan (no targeting). */
  fullScan?: FullScanState;
  now(): number;
  sleep(ms: number): Promise<void>;
};

export type ReconcileSummary = {
  installations: number;
  deleted: Array<{ vmName: string; reason: string }>;
  started: number;
  /** Adopt passes this run made; more than one means jobs waited for a slot. */
  passes: number;
  /** GitHub requests this run spent, and the last remaining quota GitHub reported. */
  requests: number;
  remainingRateLimit: number | null;
  errors: string[];
};

export function createReconcile(deps: ReconcileDeps) {
  return async function reconcile(now: number): Promise<ReconcileSummary> {
    const startedAt = deps.now();
    deps.github.resetBudget?.();
    const summary: ReconcileSummary = {
      installations: 0,
      deleted: [],
      started: 0,
      passes: 0,
      requests: 0,
      remainingRateLimit: null,
      errors: [],
    };
    let installations: number[] = [];
    try {
      installations = await deps.github.listInstallations();
    } catch (error) {
      // A rate-limited listing returns cleanly so the cron does not 500 each minute while the
      // gate backs off; no GitHub call is spent on reads that would fail the same way.
      summary.errors.push(`installations: ${(error as Error).message}`);
      return finish();
    }
    summary.installations = installations.length;
    const fleet = await readFleet(deps, summary.errors);
    const reaped = await reapVms(deps, fleet, now, summary);
    // Read the queued jobs once for the whole run and reuse them across passes: re-reading the
    // installation's repos and their runs on every pass is what exhausted the API budget.
    let passStartedAt = deps.now();
    const scan = scanFor({
      installations,
      vms: fleet.vms,
      now,
      activity: deps.activity ?? activity,
      fullScan: deps.fullScan,
    });
    const queued = await readQueued(deps, installations, scan);
    summary.errors.push(...queued.errors);
    let pass = await adoptPass(now, reaped);

    while (pass.waiting > 0 && summary.passes < ADOPT_PASSES) {
      await deps.sleep(Math.max(0, ADOPT_INTERVAL_MS - (deps.now() - passStartedAt)));
      if (deps.now() - startedAt > ADOPT_WINDOW_MS) break;
      passStartedAt = deps.now();
      pass = await adoptPass(passStartedAt, reaped);
    }
    return finish();

    async function adoptPass(at: number, exclude: ReadonlySet<string>) {
      const result = await adoptFromQueued(deps, { queuedBy: queued.queuedBy, now: at, exclude });
      summary.passes += 1;
      summary.started += result.started;
      summary.errors.push(...result.errors);
      return result;
    }

    /** Records the budget for the log line that makes the next stall visible early. */
    function finish(): ReconcileSummary {
      const budget = deps.github.budget?.();
      if (budget !== undefined) {
        summary.requests = budget.requests;
        summary.remainingRateLimit = budget.remaining;
      }
      console.log(
        `runbox: reconcile installations=${summary.installations} passes=${summary.passes} ` +
          `started=${summary.started} requests=${summary.requests} ` +
          `remaining=${summary.remainingRateLimit ?? 'unknown'}`,
      );
      return summary;
    }
  };
}

/**
 * The repos each installation should scan this pass: those with a live VM or a recent webhook,
 * or every repo when the full-scan safety net is due. Records the full scan so the next passes in
 * the interval stay targeted. With no `fullScan` state every installation gets a full scan.
 */
function scanFor(input: {
  installations: number[];
  vms: Agent37Vm[];
  now: number;
  activity: ActivitySource;
  fullScan?: FullScanState;
}): Map<number, string[] | undefined> {
  const vmRepos = new Map<number, Set<string>>();
  for (const vm of input.vms) {
    const repo = vm.metadata?.repo;
    const installationId = Number(vm.metadata?.installation_id);
    if (repo === undefined || !Number.isInteger(installationId)) continue;
    const repos = vmRepos.get(installationId) ?? new Set<string>();
    repos.add(repo);
    vmRepos.set(installationId, repos);
  }
  const scan = new Map<number, string[] | undefined>();
  for (const installationId of input.installations) {
    // No full-scan state means no targeting: scan every repo, as before this change.
    if (input.fullScan === undefined) {
      scan.set(installationId, undefined);
      continue;
    }
    const active = new Set<string>(vmRepos.get(installationId) ?? []);
    for (const repo of input.activity.repos(installationId, input.now)) active.add(repo);
    const decision = decideScan({
      active: [...active],
      lastFullScanAt: input.fullScan.last(installationId),
      now: input.now,
      fullIntervalMs: FULL_SCAN_INTERVAL_MS,
    });
    if (decision.full) {
      input.fullScan.mark(installationId, input.now);
      scan.set(installationId, undefined);
    } else {
      scan.set(installationId, decision.repos);
    }
  }
  return scan;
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
