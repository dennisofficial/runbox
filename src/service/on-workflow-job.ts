import { Agent37Error, type Agent37Port, type Agent37Vm } from '../agent37/client';
import { decideQueued } from '../core/decide';
import { canonicalLabel, type RunnerSpec, runboxLabel } from '../core/label';
import { isBeyondMaxVms } from '../core/limit';
import {
  CLAIM_DOCKER_TIMEOUT_MS,
  claimProbe,
  MAX_CLAIM_ATTEMPTS,
  type PoolEntry,
  pickClaimable,
} from '../core/pool';
import { ownedVms } from '../core/scope';
import { chooseVmType, type VmType } from '../core/vm-type';
import { isPoolVm, toPoolVm } from './pool';

/** Orchestration for `workflow_job` (queued / completed). State lives in Agent37 metadata. */

/** Only instances whose name starts with this prefix belong to this deployment. */
export const RUNBOX_VM_PREFIX = 'runbox-';

/** The claim directory on a pool VM. The first exec to `mkdir` it wins; later claimers see it exist. */
const CLAIM_DIR = '/root/.runbox-claim';

export type ControllerSettings = {
  maxVms: number;
  allowPublicRepos: boolean;
  /** This deployment's GitHub App id. VMs are scoped by it on one shared Agent37 account. */
  appId: number;
  /** Pre-booted, stopped pool VMs to keep per label. Empty means no pool. */
  pool: PoolEntry[];
  /** The pinned image a claimable pool VM must have been built from. */
  image: string;
  /** Probability that a new VM is a `performance` instance, from `RUNBOX_PERF_SHARE`. */
  perfShare: number;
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
    }): Promise<boolean>;
  };
  agent37: Agent37Port;
  settings: ControllerSettings;
  bootstrapScript: string;
  /** Re-syncs the Agent37 runner template with the pinned image; used once to heal a missing template. */
  ensureTemplate(): Promise<void>;
  now(): number;
  /** Waits between `docker info` probes during a claim; tests pass a fake that advances `now`. */
  sleep(ms: number): Promise<void>;
};

export type QueuedEvent = {
  installationId: number;
  job: { id: number; labels: string[] };
  repo: string;
  repoIsPublic: boolean;
  runId: number;
};

export type QueuedResult =
  | { kind: 'started'; vmName: string; spec: RunnerSpec }
  | { kind: 'already-started'; vmName: string }
  | { kind: 'skipped'; reason: string }
  | { kind: 'deferred'; reason: DeferReason };

export type DeferReason = 'agent37-quota' | 'agent37-capacity' | 'max-vms';

export const vmNameFor = (jobId: number): string => `${RUNBOX_VM_PREFIX}${jobId}`;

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
 */
const metadataFor = (
  jobId: number,
  repo: string,
  installationId: number,
  label: string,
  appId: number,
): Record<string, string> => ({
  runbox: '1',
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

/**
 * Probes `docker info` on a just-started VM until it answers or the claim deadline passes. A
 * stopped VM greets docker in a few seconds; one still silent past CLAIM_DOCKER_TIMEOUT_MS is
 * abandoned. Returns false on the deadline, so the caller recycles the VM and claims another.
 */
async function waitForDocker(deps: ControllerDeps, id: string): Promise<boolean> {
  const started = deps.now();
  for (;;) {
    let ready = false;
    try {
      ready =
        (
          await deps.agent37.exec(id, 'docker info --format {{.ServerVersion}}', {
            timeoutMs: CLAIM_DOCKER_TIMEOUT_MS,
          })
        ).exitCode === 0;
    } catch {
      // The VM is still booting, or the probe hit its own deadline; either way not ready yet.
    }
    const decision = claimProbe({ ready, elapsedMs: deps.now() - started });
    if (decision === 'ready') return true;
    if (decision === 'give-up') return false;
    await deps.sleep(500);
  }
}

/**
 * Claims a stopped pool VM for a job: start it, wait for docker, win the claim directory, record
 * the claim in metadata, then run the bootstrap with the job's JIT config. A VM too slow to boot
 * is deleted so reconcile refills the pool, and the next stopped VM is tried. Returns the VM name,
 * or null when no VM fits or every claim is lost, so the caller falls back to a cold create.
 */
async function claimPoolVm(
  deps: ControllerDeps,
  input: {
    live: Agent37Vm[];
    installationId: number;
    job: { id: number; labels: string[] };
    repo: string;
    spec: RunnerSpec;
  },
): Promise<string | null> {
  const label = canonicalLabel(input.spec);
  const poolVms = input.live.filter(isPoolVm).map(toPoolVm);
  if (poolVms.length === 0) return null;
  const exclude = new Set<string>();
  const [owner = '', repoName = ''] = input.repo.split('/');

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    const target = pickClaimable({
      vms: poolVms,
      label,
      image: deps.settings.image,
      exclude,
    });
    if (target === null) return null;
    exclude.add(target.name);
    try {
      await deps.agent37.startVm(target.id);
      if (!(await waitForDocker(deps, target.id))) {
        // Too slow to boot: drop it so reconcile refills the pool, and try the next stopped VM.
        await deps.agent37.deleteVm(target.id).catch(() => undefined);
        console.log(`runbox: pool ${target.name} did not answer docker in time, recycled`);
        continue;
      }
      // First exec to create the claim directory wins; a loser sees it already exist (non-zero).
      if ((await deps.agent37.exec(target.id, `mkdir ${CLAIM_DIR}`)).exitCode !== 0) continue;
      await deps.agent37
        .updateMetadata(target.id, {
          pool: '1',
          app_id: String(deps.settings.appId),
          state: 'claimed',
          job_id: String(input.job.id),
          repo: input.repo,
          installation_id: String(input.installationId),
          label,
          image: deps.settings.image,
        })
        .catch(() => undefined);
      const jit = await deps.github.generateJitConfig({
        installationId: input.installationId,
        owner,
        repo: repoName,
        name: target.name,
        labels: input.job.labels,
      });
      const result = await deps.agent37.exec(
        target.id,
        bootstrapCommand(deps.bootstrapScript, jit),
      );
      if (result.exitCode !== 0) {
        throw new Error(`bootstrap failed for ${target.name}: ${result.stderr.slice(0, 500)}`);
      }
      return target.name;
    } catch (error) {
      console.log(`runbox: pool claim ${target.name} failed: ${(error as Error).message}`);
    }
  }
  return null;
}

export async function handleQueued(
  deps: ControllerDeps,
  event: QueuedEvent,
): Promise<QueuedResult> {
  const vmName = vmNameFor(event.job.id);
  const live = ownedVms(
    await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX }),
    deps.settings.appId,
  );
  if (live.some((vm) => vm.name === vmName)) {
    return { kind: 'already-started', vmName };
  }

  // A replayed webhook for a job already claimed onto a pool VM must not start it again.
  const claimedVm = live.find(
    (vm) =>
      isPoolVm(vm) &&
      vm.metadata?.state === 'claimed' &&
      vm.metadata?.job_id === String(event.job.id),
  );
  if (claimedVm !== undefined) {
    return { kind: 'already-started', vmName: claimedVm.name };
  }

  const [owner = '', repoName = ''] = event.repo.split('/');
  const runFromFork = await deps.github.isForkRun({
    installationId: event.installationId,
    owner,
    repo: repoName,
    runId: event.runId,
  });
  const decision = decideQueued({
    job: event.job,
    maxVms: deps.settings.maxVms,
    allowPublicRepos: deps.settings.allowPublicRepos,
    runningVmCount: live.filter((vm) => vm.status !== 'stopped').length,
    repoIsPublic: event.repoIsPublic,
    runFromFork,
  });
  if (decision.kind === 'skip') {
    if (decision.reason === 'max-vms') return defer(event.job.id, 'max-vms');
    return { kind: 'skipped', reason: decision.reason };
  }

  const spec = decision.spec;

  // A warm pool VM boots from a stopped snapshot in a few seconds. Claim one before paying for a
  // cold create; on no fit or a lost claim, fall through to the cold path.
  const claimed = await claimPoolVm(deps, {
    live,
    installationId: event.installationId,
    job: event.job,
    repo: event.repo,
    spec,
  });
  if (claimed !== null) {
    return { kind: 'started', vmName: claimed, spec };
  }

  const label = runboxLabel(event.job.labels) ?? 'runbox';
  const vmType: VmType = chooseVmType({
    share: deps.settings.perfShare,
    random: Math.random,
  });
  const jit = await deps.github.generateJitConfig({
    installationId: event.installationId,
    owner,
    repo: repoName,
    name: vmName,
    labels: event.job.labels,
  });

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
    if (!(error instanceof Agent37Error)) throw error;
    // A full account or region is not a failed job: leave it queued for the minute reconcile.
    const deferred = capacityReason(error);
    if (deferred !== null) return defer(event.job.id, deferred);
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
        if (retryDeferred !== null) return defer(event.job.id, retryDeferred);
        if (retryError.status === 409) {
          return { kind: 'already-started', vmName };
        }
      }
      throw retryError;
    }
  }

  // Concurrent queued webhooks each passed the pre-create count and created a VM, so the limit
  // can be overrun. Re-list and rank this VM: if it is past the limit, delete it before the JIT
  // runner starts and leave the job queued for reconcile to adopt when capacity frees.
  const ranked = ownedVms(
    await deps.agent37.listVms({ prefix: RUNBOX_VM_PREFIX }),
    deps.settings.appId,
  ).filter((candidate) => candidate.status !== 'stopped');
  if (isBeyondMaxVms({ vms: ranked, maxVms: deps.settings.maxVms, selfName: vmName })) {
    await deps.agent37.deleteVm(vm.id);
    return defer(event.job.id, 'max-vms');
  }

  const script = await deps.agent37.exec(vm.id, bootstrapCommand(deps.bootstrapScript));
  if (script.exitCode !== 0) {
    throw new Error(`bootstrap failed for ${vmName}: ${script.stderr.slice(0, 500)}`);
  }

  return { kind: 'started', vmName, spec };
}

export type CompletedEvent = {
  /** `workflow_job.runner_name`: the VM that actually ran the job, not the one its id implies. */
  runnerName: string | null;
  job: { startedAt: string | null; completedAt: string | null };
};

export type CompletedResult =
  | { kind: 'deleted'; vmName: string; minutes: number }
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
  const vms = ownedVms(await deps.agent37.listVms({ prefix: runnerName }), deps.settings.appId);
  const vm = vms.find((candidate) => candidate.name === runnerName);
  if (vm !== undefined) {
    await deps.agent37.deleteVm(vm.id);
  }
  return { kind: 'deleted', vmName: runnerName, minutes };
}
