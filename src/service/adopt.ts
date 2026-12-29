import pMap from 'p-map';
import type { Agent37Port, Agent37Vm } from '../agent37/client';
import {
  NO_RUNNER_GRACE_MS,
  planAdopt,
  type QueuedMatch,
  type RunnerInfo,
  runnerStateFor,
  type VmSupply,
} from '../core/decide';
import { parseRunsOn, runboxLabel } from '../core/label';
import { repoMaxVms, vmsOfRepo } from '../core/repo-limit';
import { ownedVms } from '../core/scope';
import type { GithubJob } from '../github/app';
import { activity } from './activity';
import {
  type ControllerSettings,
  jobIdFromVmName,
  type QueuedResult,
  RUNBOX_VM_PREFIX,
  vmNameFor,
} from './on-workflow-job';

/** Adoption: start a VM for each queued job that no live VM covers, within the free VM slots. */

/** Agent37 and GitHub calls in flight at once while one pass starts or reaps VMs. */
export const IO_CONCURRENCY = 8;

export type RunnersByRepo = Map<string, Map<string, RunnerInfo> | null>;

export type AdoptDeps = {
  github: {
    listQueuedJobs(input: { installationId: number; repos?: string[] }): Promise<GithubJob[]>;
    listRunners(input: {
      installationId: number;
      owner: string;
      repo: string;
    }): Promise<Array<{ id: number; name: string; busy: boolean }>>;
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
      /** The run's head repository from the run list; the fork check decides from it. */
      headRepoFullName: string | null;
    },
  ): Promise<QueuedResult>;
};

/** This deployment's VMs and each of their repos' runner lists, read once per pass. */
export type Fleet = { vms: Agent37Vm[]; runnersByRepo: RunnersByRepo };

/** `waiting`: uncovered queued jobs left queued because no VM slot was free. */
export type AdoptSummary = { started: number; waiting: number; errors: string[] };

export const runnersFor = (
  vm: Agent37Vm,
  byRepo: RunnersByRepo,
): Map<string, RunnerInfo> | null => {
  const repo = vm.metadata?.repo;
  if (repo === undefined) return null;
  return byRepo.get(repo) ?? null;
};

export async function readFleet(deps: AdoptDeps, errors: string[]): Promise<Fleet> {
  const vms = ownedVms(
    await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX }),
    deps.settings.appId,
  );
  return { vms, runnersByRepo: await listRunnersByRepo(deps, vms, errors) };
}

/** Fetches each repo's runner list once. A failed fetch is `null`, so its VMs are left alone. */
async function listRunnersByRepo(
  deps: AdoptDeps,
  vms: Agent37Vm[],
  errors: string[],
): Promise<RunnersByRepo> {
  const firstVmByRepo = new Map<string, Agent37Vm>();
  for (const vm of vms) {
    const repo = vm.metadata?.repo;
    if (repo !== undefined && !firstVmByRepo.has(repo)) firstVmByRepo.set(repo, vm);
  }
  const byRepo: RunnersByRepo = new Map();
  await pMap(
    firstVmByRepo,
    async ([repo, vm]) => {
      const installationId = Number(vm.metadata?.installation_id);
      const [owner, repoName] = repo.split('/');
      if (!owner || !repoName || !Number.isInteger(installationId)) {
        byRepo.set(repo, null);
        return;
      }
      try {
        const runners = await deps.github.listRunners({ installationId, owner, repo: repoName });
        byRepo.set(
          repo,
          new Map(runners.map((runner) => [runner.name, { id: runner.id, busy: runner.busy }])),
        );
      } catch (error) {
        errors.push(`runners ${repo}: ${(error as Error).message}`);
        byRepo.set(repo, null);
      }
    },
    { concurrency: IO_CONCURRENCY },
  );
  return byRepo;
}

function buildSupply(fleet: Fleet, now: number): VmSupply[] {
  const supply: VmSupply[] = [];
  for (const vm of fleet.vms) {
    const repo = vm.metadata?.repo;
    const label = vm.metadata?.label;
    if (repo === undefined || label === undefined) continue;
    const state = runnerStateFor({ vmName: vm.name, runners: runnersFor(vm, fleet.runnersByRepo) });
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

/**
 * Adopted VMs get a suffix from a 30-second time bucket, not a random one. Two adopters that
 * race for the same job then pick the same name, and the second collides instead of making a
 * duplicate VM. A later bucket gives a new name when the job's earlier VM ran another job.
 */
const ADOPT_NAME_BUCKET_MS = 30_000;
const adoptSuffix = (now: number): string =>
  `t${Math.floor(now / ADOPT_NAME_BUCKET_MS).toString(36)}`;

/**
 * One adoption pass over the given installations. It reads the queued jobs first and the VMs
 * after, so a VM that a webhook made meanwhile covers its job. The free slots are counted once,
 * so the starts of one pass run in parallel without overrunning `maxVms`.
 */
export async function adoptQueued(
  deps: AdoptDeps,
  input: {
    installations: number[];
    now: number;
    exclude?: ReadonlySet<string>;
    /** Per installation, the repos to scan for queued jobs; see readQueued. */
    scan?: Map<number, string[] | undefined>;
  },
): Promise<AdoptSummary> {
  const { queuedBy, errors } = await readQueued(deps, input.installations, input.scan);
  const summary = await adoptFromQueued(deps, { queuedBy, now: input.now, exclude: input.exclude });
  summary.errors.unshift(...errors);
  return summary;
}

export type QueuedBy = Map<number, QueuedRunbox>;

/**
 * Reads each installation's queued runbox jobs once. Reconcile reads this once per run and reuses
 * it across its adopt passes, so a burst of deferred jobs costs the GitHub fan-out once a minute.
 * `scan` limits each installation to the given repos; undefined means the full repo list, an empty
 * list means nothing is active. Reconcile passes it so idle repos cost no requests.
 */
export async function readQueued(
  deps: AdoptDeps,
  installations: number[],
  scan?: Map<number, string[] | undefined>,
): Promise<{ queuedBy: QueuedBy; errors: string[] }> {
  const queuedBy: QueuedBy = new Map();
  const errors: string[] = [];
  for (const installationId of installations) {
    const repos = scan?.get(installationId);
    // A targeted scan with no active repos reads nothing this pass; the full-scan safety net at
    // the reconcile level covers any queued job a lost webhook would hide.
    if (scan !== undefined && repos !== undefined && repos.length === 0) continue;
    try {
      const queued = runboxJobs(await deps.github.listQueuedJobs({ installationId, repos }));
      if (queued.matches.length > 0) queuedBy.set(installationId, queued);
    } catch (error) {
      errors.push(`installation ${installationId}: ${(error as Error).message}`);
    }
  }
  return { queuedBy, errors };
}

/** One adoption pass over an already-read queued set: reads the fleet, then starts the deficit. */
export async function adoptFromQueued(
  deps: AdoptDeps,
  input: { queuedBy: QueuedBy; now: number; exclude?: ReadonlySet<string> },
): Promise<AdoptSummary> {
  const summary: AdoptSummary = { started: 0, waiting: 0, errors: [] };
  const { queuedBy } = input;
  // Nothing waits: skip the VM and runner reads, which cost an Agent37 and a GitHub call.
  if (queuedBy.size === 0) return summary;

  const read = await readFleet(deps, summary.errors);
  const fleet = { ...read, vms: read.vms.filter((vm) => !input.exclude?.has(vm.id)) };
  const supply = buildSupply(fleet, input.now);
  const live = fleet.vms.filter((vm) => vm.status !== 'stopped');
  let freeSlots = deps.settings.maxVms - live.length;
  const repoFreeSlots = (repo: string) =>
    repoMaxVms(deps.settings.repoLimits, repo) - vmsOfRepo(live, repo).length;

  for (const [installationId, { matches, byId }] of queuedBy) {
    const plan = planAdopt({ queued: matches, supply, freeSlots, repoFreeSlots });
    freeSlots -= plan.start.length;
    summary.waiting += plan.waiting;
    const jobs = plan.start.flatMap((id) => byId.get(id) ?? []);
    const vmName = (jobId: number) => vmNameFor(jobId, adoptSuffix(input.now));
    await pMap(jobs, (job) => startOne(deps, { installationId, job, vmName, summary }), {
      concurrency: IO_CONCURRENCY,
    });
  }
  return summary;
}

type QueuedRunbox = { matches: QueuedMatch[]; byId: Map<number, GithubJob> };

/** The runbox jobs of a queue, oldest first: a deferred job keeps its place as capacity frees. */
function runboxJobs(queued: GithubJob[]): QueuedRunbox {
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
  return { matches, byId };
}

async function startOne(
  deps: AdoptDeps,
  input: {
    installationId: number;
    job: GithubJob;
    vmName: (jobId: number) => string;
    summary: AdoptSummary;
  },
): Promise<void> {
  const { job, summary } = input;
  try {
    const result = await deps.startQueued(input.installationId, {
      id: job.id,
      labels: job.labels,
      repo: `${job.owner}/${job.repo}`,
      repoIsPublic: job.repoIsPublic,
      runId: job.runId,
      vmName: input.vmName(job.id),
      headRepoFullName: job.headRepoFullName,
    });
    if (result.kind === 'started') summary.started += 1;
  } catch (error) {
    summary.errors.push(`start ${job.id}: ${(error as Error).message}`);
  }
}

/**
 * A `completed` webhook freed a slot while the VMs were at the limit: start the oldest queued
 * job that waits for one now, instead of at the next reconcile. Scoped to the repos with recent
 * activity, so a burst of completions does not each fan out over every installed repo; when none
 * is known the scan falls back to the full repo list.
 */
export function fillFreedSlot(
  deps: AdoptDeps,
  input: { installationId: number; now: number },
): Promise<AdoptSummary> {
  const active = activity.repos(input.installationId, input.now);
  const scan = new Map<number, string[] | undefined>([
    [input.installationId, active.length > 0 ? active : undefined],
  ]);
  return adoptQueued(deps, { installations: [input.installationId], now: input.now, scan });
}
