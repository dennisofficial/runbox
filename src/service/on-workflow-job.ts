import { Agent37Error, type Agent37Port, type Agent37Vm } from '../agent37/client';
import { decideQueued, type MaxVmsReason } from '../core/decide';
import { parseRunsOn, type RunnerSpec, runboxLabel } from '../core/label';
import { isBeyondMaxVms } from '../core/limit';
import { type RepoLimits, repoMaxVms, vmsOfRepo } from '../core/repo-limit';
import { ownedVms } from '../core/scope';
import { chooseVmType, type PerfSetting, type VmType } from '../core/vm-type';
import type { GithubJobDetail } from '../github/app';

/** Orchestration for `workflow_job` (queued / completed). State lives in Agent37 metadata. */

/** Only instances whose name starts with this prefix belong to this deployment. */
export const RUNBOX_VM_PREFIX = 'runbox-';
/** The bootstrap starts the runner and returns; a VM that does not answer by then is broken. */
export const BOOTSTRAP_TIMEOUT_MS = 120_000;

export type ControllerSettings = {
  maxVms: number;
  /** Limits per repo, under `maxVms`, from `RUNBOX_REPO_MAX_VMS`. */
  repoLimits: RepoLimits;
  allowPublicRepos: boolean;
  /** This deployment's GitHub App id. VMs are scoped by it on one shared Agent37 account. */
  appId: number;
  /** How a new VM picks its type, from `RUNBOX_PERF_MODE` and `RUNBOX_PERF_SCHEDULE`. */
  perf: PerfSetting;
};

export type ControllerDeps = {
  github: {
    generateJitConfig(input: {
      installationId: number;
      owner: string;
      repo: string;
      name: string;
      labels: string[];
    }): Promise<string>;
    isForkRun(input: {
      installationId: number;
      owner: string;
      repo: string;
      runId: number;
      /** The run's head repository from the webhook payload, used if the API lookup fails. */
      headRepoFullName?: string | null;
    }): Promise<boolean | null>;
    getJob(input: {
      installationId: number;
      owner: string;
      repo: string;
      jobId: number;
    }): Promise<GithubJobDetail>;
    deleteRunnerByName(input: {
      installationId: number;
      owner: string;
      repo: string;
      name: string;
    }): Promise<void>;
  };
  agent37: Agent37Port;
  settings: ControllerSettings;
  bootstrapScript: string;
  /** Re-syncs the Agent37 runner template with the pinned image; used once to heal a missing template. */
  ensureTemplate(): Promise<void>;
  now(): number;
};

export type QueuedEvent = {
  installationId: number;
  job: { id: number; labels: string[] };
  repo: string;
  repoIsPublic: boolean;
  runId: number;
  /** The run's head repository, when the webhook payload carries it; used if the API fails. */
  headRepoFullName?: string | null;
};

export type QueuedResult =
  | { kind: 'started'; vmName: string; spec: RunnerSpec }
  | { kind: 'already-started'; vmName: string }
  | { kind: 'skipped'; reason: string }
  | { kind: 'deferred'; reason: DeferReason };

export type DeferReason = 'agent37-quota' | 'agent37-capacity' | 'fork-check' | MaxVmsReason;

/**
 * The webhook names a VM after its job so a duplicate `queued` event maps to the same VM. A VM
 * reconcile adopts for a job whose trigger VM another job took gets a suffix, so it never collides
 * with that busy VM.
 */
export const vmNameFor = (jobId: number, suffix?: string): string =>
  suffix === undefined ? `${RUNBOX_VM_PREFIX}${jobId}` : `${RUNBOX_VM_PREFIX}${jobId}-${suffix}`;

/**
 * The job a runbox VM/runner name refers to. Accepts `runbox-<id>` and `runbox-<id>-<suffix>` for
 * any lowercase alphanumeric suffix (both reconcile's random suffix and the webhook's `displaced`).
 * Null for any name that is not a runbox VM or has no numeric job id.
 */
export const jobIdFromVmName = (name: string): number | null => {
  if (!name.startsWith(RUNBOX_VM_PREFIX)) return null;
  const match = /^(\d+)(?:-[a-z0-9]+)?$/.exec(name.slice(RUNBOX_VM_PREFIX.length));
  return match === null ? null : Number(match[1]);
};

/** One log line per deferral, so a full quota or region shows in the deployment logs. */
const defer = (jobId: number, reason: DeferReason): QueuedResult => {
  console.log(`runbox: defer job=${jobId} reason=${reason}`);
  return { kind: 'deferred', reason };
};

/** Maps a typed Agent37 create error to a deferral, or null when it is not a capacity problem. */
const capacityReason = (error: Agent37Error): DeferReason | null => {
  if (error.code === 'instance_limit_reached') return 'agent37-quota';
  if (error.code === 'no_capacity') return 'agent37-capacity';
  return null;
};

/**
 * Metadata ties the VM to its trigger job and to the repo whose runner list reconcile reads it
 * back from. `label` is the runbox routing token, so adoption can count VMs per repo and label.
 * `app_id` scopes the VM to this deployment when two deployments share one Agent37 account.
 * `service` names the owner on the shared Agent37 account, next to the other services' VMs.
 */
const metadataFor = (
  jobId: number,
  repo: string,
  installationId: number,
  label: string,
  appId: number,
): Record<string, string> => ({
  runbox: '1',
  service: 'runbox',
  job_id: String(jobId),
  repo,
  installation_id: String(installationId),
  label,
  app_id: String(appId),
});

/** Writes the bootstrap script on the VM and runs it, passing the JIT config when it is not VM env. */
function bootstrapCommand(script: string, jit?: string): string {
  const scriptB64 = Buffer.from(script, 'utf8').toString('base64');
  const base = `echo ${scriptB64} | base64 -d > /tmp/runbox-bootstrap.sh && chmod 700 /tmp/runbox-bootstrap.sh`;
  if (jit === undefined) return `${base} && bash /tmp/runbox-bootstrap.sh`;
  const jitB64 = Buffer.from(jit, 'utf8').toString('base64');
  return `${base} && echo ${jitB64} | base64 -d > /tmp/runbox-jit && RUNBOX_JIT="$(cat /tmp/runbox-jit)" bash /tmp/runbox-bootstrap.sh; rc=$?; rm -f /tmp/runbox-jit; exit $rc`;
}

export async function handleQueued(
  deps: ControllerDeps,
  event: QueuedEvent,
  /** A caller-supplied VM name; reconcile passes a unique one so it never collides. */
  options: { vmName?: string } = {},
): Promise<QueuedResult> {
  // The routing label decides first: a job that is not for runbox never reaches GitHub, so a
  // non-runbox job can never fail here or spend an API call.
  if (parseRunsOn(event.job.labels) === null) {
    return { kind: 'skipped', reason: 'no-label' };
  }

  const vmName = options.vmName ?? vmNameFor(event.job.id);
  const [owner = '', repoName = ''] = event.repo.split('/');

  // The VM list and the fork check are independent, so they run together instead of one after the
  // other; both are on the path to starting the runner.
  const [live, runFromFork] = await Promise.all([
    deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX }),
    deps.github.isForkRun({
      installationId: event.installationId,
      owner,
      repo: repoName,
      runId: event.runId,
      headRepoFullName: event.headRepoFullName,
    }),
  ]);

  const owned = ownedVms(live, deps.settings.appId);
  if (owned.some((vm) => vm.name === vmName)) {
    return { kind: 'already-started', vmName };
  }
  // The fork status could not be decided safely: leave the job queued for the minute reconcile
  // to retry it, rather than failing the webhook or guessing a fork is safe to start.
  if (runFromFork === null) {
    return defer(event.job.id, 'fork-check');
  }

  const running = owned.filter((vm) => vm.status !== 'stopped');
  const repoLimit = repoMaxVms(deps.settings.repoLimits, event.repo);
  const decision = decideQueued({
    job: event.job,
    maxVms: deps.settings.maxVms,
    allowPublicRepos: deps.settings.allowPublicRepos,
    runningVmCount: running.length,
    repoMaxVms: repoLimit,
    repoRunningVmCount: vmsOfRepo(running, event.repo).length,
    repoIsPublic: event.repoIsPublic,
    runFromFork,
  });
  if (decision.kind === 'skip') {
    if (decision.reason === 'max-vms' || decision.reason === 'repo-max-vms') {
      return defer(event.job.id, decision.reason);
    }
    return { kind: 'skipped', reason: decision.reason };
  }

  const spec = decision.spec;

  const label = runboxLabel(event.job.labels) ?? 'runbox';
  const vmType: VmType = chooseVmType({
    setting: deps.settings.perf,
    now: new Date(deps.now()),
  });
  const jit = await deps.github.generateJitConfig({
    installationId: event.installationId,
    owner,
    repo: repoName,
    name: vmName,
    labels: event.job.labels,
  });

  // generateJitConfig registered a runner named vmName. Every path below that does not end with a
  // bootstrapped VM must delete that registration: a leaked registration lingers offline forever
  // and inflates every runner-list call (the API pages by 100), until the installation's GitHub
  // budget is exhausted. A 409 (already started) keeps the registration its live VM will use.
  const discardJit = async () => {
    try {
      await deps.github.deleteRunnerByName({
        installationId: event.installationId,
        owner,
        repo: repoName,
        name: vmName,
      });
    } catch (deleteError) {
      console.error(`runbox: discard runner ${vmName} failed: ${(deleteError as Error).message}`);
    }
  };

  const createVm = () =>
    deps.agent37.createVm({
      name: vmName,
      spec,
      type: vmType,
      env: {
        RUNBOX_JIT: jit,
        RUNBOX_JOB_ID: String(event.job.id),
        RUNBOX_VM_TYPE: vmType,
      },
      metadata: {
        ...metadataFor(event.job.id, event.repo, event.installationId, label, deps.settings.appId),
        vm_type: vmType,
      },
      idempotencyKey: vmName,
    });

  let vm: Agent37Vm;
  try {
    vm = await createVm();
  } catch (error) {
    if (!(error instanceof Agent37Error)) {
      await discardJit();
      throw error;
    }
    // A full account or region is not a failed job: leave it queued for the minute reconcile.
    const deferred = capacityReason(error);
    if (deferred !== null) {
      await discardJit();
      return defer(event.job.id, deferred);
    }
    // A replayed create for the same job is not an error: the first attempt already started it.
    if (error.status === 409) {
      return { kind: 'already-started', vmName };
    }
    // A missing or stale template is healed once here, then the create is retried once.
    await deps.ensureTemplate();
    try {
      vm = await createVm();
    } catch (retryError) {
      if (retryError instanceof Agent37Error) {
        const retryDeferred = capacityReason(retryError);
        if (retryDeferred !== null) {
          await discardJit();
          return defer(event.job.id, retryDeferred);
        }
        if (retryError.status === 409) {
          return { kind: 'already-started', vmName };
        }
      }
      await discardJit();
      throw retryError;
    }
  }

  // Concurrent queued webhooks each passed the pre-create count and created a VM, so the limit
  // can be overrun. Re-list and rank this VM: if it is past the limit, delete it before the JIT
  // runner starts and leave the job queued for reconcile to adopt when capacity frees. This must
  // finish before the runner starts: a runner that already took a job cannot be deleted safely.
  const ranked = ownedVms(
    await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX }),
    deps.settings.appId,
  ).filter((candidate) => candidate.status !== 'stopped');
  const beyond: MaxVmsReason | null = isBeyondMaxVms({
    vms: ranked,
    maxVms: deps.settings.maxVms,
    selfName: vmName,
  })
    ? 'max-vms'
    : isBeyondMaxVms({
          vms: vmsOfRepo(ranked, event.repo),
          maxVms: repoLimit,
          selfName: vmName,
        })
      ? 'repo-max-vms'
      : null;
  if (beyond !== null) {
    await deps.agent37.deleteVm(vm.id);
    await discardJit();
    return defer(event.job.id, beyond);
  }

  const script = await deps.agent37.exec(vm.id, bootstrapCommand(deps.bootstrapScript), {
    timeoutMs: BOOTSTRAP_TIMEOUT_MS,
  });
  if (script.exitCode !== 0) {
    console.error(
      `runbox: bootstrap failed job=${event.job.id} vm=${vmName}: ${script.stderr.slice(0, 500)}`,
    );
    await discardJit();
    throw new Error(`bootstrap failed for ${vmName}: ${script.stderr.slice(0, 500)}`);
  }

  return { kind: 'started', vmName, spec };
}

export type InProgressEvent = {
  installationId: number;
  /** The job that is now running (the `workflow_job.id` of the in_progress event). */
  jobId: number;
  runnerName: string | null;
  repo: string;
  repoIsPublic: boolean;
};

export type InProgressResult =
  | { kind: 'requeued'; result: QueuedResult }
  | { kind: 'ignored'; reason: string };

/**
 * When a job starts on a VM named for another job, the older job whose VM that was lost its
 * runner: GitHub hands a JIT runner to any matching queued job. If that displaced job is still
 * queued, start a fresh VM for it under a distinct, deterministic name so a retried webhook is
 * idempotent. Left to reconcile when that name is already the runner that displaced it.
 */
export async function handleInProgress(
  deps: ControllerDeps,
  event: InProgressEvent,
): Promise<InProgressResult> {
  const runnerName = event.runnerName;
  if (runnerName === null || !runnerName.startsWith(RUNBOX_VM_PREFIX)) {
    return { kind: 'ignored', reason: 'no-runbox-runner' };
  }
  const displacedId = jobIdFromVmName(runnerName);
  if (displacedId === null) {
    return { kind: 'ignored', reason: 'unparsable-runner' };
  }
  // The job is running on its own VM: nothing was displaced.
  if (displacedId === event.jobId) {
    return { kind: 'ignored', reason: 'runner-matches-job' };
  }
  const displacedName = vmNameFor(displacedId, 'displaced');
  // The runner now running is itself the displaced VM we would start for the lost job, so that
  // name is taken and starting it again would collide. Leave the job to reconcile instead.
  if (runnerName === displacedName) {
    return { kind: 'ignored', reason: 'displaced-vm-taken' };
  }
  const [owner = '', repoName = ''] = event.repo.split('/');
  const job = await deps.github.getJob({
    installationId: event.installationId,
    owner,
    repo: repoName,
    jobId: displacedId,
  });
  if (job.status !== 'queued') {
    return { kind: 'ignored', reason: 'displaced-job-not-queued' };
  }
  const result = await handleQueued(
    deps,
    {
      installationId: event.installationId,
      job: { id: job.id, labels: job.labels },
      repo: event.repo,
      repoIsPublic: event.repoIsPublic,
      runId: job.runId,
    },
    { vmName: displacedName },
  );
  return { kind: 'requeued', result };
}

export type CompletedEvent = {
  /** The installation the job ran under, so its runner registration can be deleted. */
  installationId?: number;
  /** `owner/repo` the job ran in, for the same reason. */
  repo?: string;
  /** `workflow_job.runner_name`: the VM that actually ran the job, not the one its id implies. */
  runnerName: string | null;
  job: { startedAt: string | null; completedAt: string | null };
};

export type CompletedResult =
  /**
   * `atLimit`: the live VMs were at `maxVms`, or those of this repo at its own limit, before this
   * delete, so a deferred job may now fit.
   */
  | { kind: 'deleted'; vmName: string; minutes: number; atLimit: boolean }
  | { kind: 'skipped'; reason: string };

const minutesBetween = (startIso: string | null, endIso: string | null, now: number): number => {
  const end = endIso === null ? now : Date.parse(endIso);
  const start = startIso === null ? end : Date.parse(startIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  return Math.max(1, Math.round((end - start) / 60_000));
};

/**
 * Deletes the VM that ran the job, named by GitHub in `runner_name`. A job can land on a VM that
 * another queued job created, so the job id is never the VM name here.
 */
export async function handleCompleted(
  deps: ControllerDeps,
  event: CompletedEvent,
): Promise<CompletedResult> {
  const minutes = minutesBetween(event.job.startedAt, event.job.completedAt, deps.now());
  const runnerName = event.runnerName;
  if (runnerName === null || !runnerName.startsWith(RUNBOX_VM_PREFIX)) {
    return { kind: 'skipped', reason: 'no-runbox-runner' };
  }
  const vms = ownedVms(
    await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX }),
    deps.settings.appId,
  );
  const vm = vms.find((candidate) => candidate.name === runnerName);
  const live = vms.filter((candidate) => candidate.status !== 'stopped');
  const repo = vm?.metadata?.repo;
  const repoAtLimit =
    repo !== undefined &&
    vmsOfRepo(live, repo).length >= repoMaxVms(deps.settings.repoLimits, repo);
  if (vm !== undefined) {
    await deps.agent37.deleteVm(vm.id);
  }
  // Delete the runner registration too, so it does not linger offline. A JIT ephemeral runner is
  // usually removed by GitHub once its job finishes; this covers the registrations that are not.
  await deleteRunnerRegistration(deps, event, runnerName);
  return {
    kind: 'deleted',
    vmName: runnerName,
    minutes,
    atLimit: vm !== undefined && (live.length >= deps.settings.maxVms || repoAtLimit),
  };
}

/** Best-effort removal of a finished job's runner registration; a failure is logged, not fatal. */
async function deleteRunnerRegistration(
  deps: ControllerDeps,
  event: CompletedEvent,
  runnerName: string,
): Promise<void> {
  if (event.installationId === undefined || event.repo === undefined) return;
  const [owner, repo] = event.repo.split('/');
  if (!owner || !repo) return;
  try {
    await deps.github.deleteRunnerByName({
      installationId: event.installationId,
      owner,
      repo,
      name: runnerName,
    });
  } catch (error) {
    console.error(`runbox: delete runner ${runnerName} failed: ${(error as Error).message}`);
  }
}
