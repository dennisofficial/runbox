import type { Agent37Port } from '../agent37/client';
import { decideQueued } from '../core/decide';
import type { RunnerSpec } from '../core/label';

/** Orchestration for `workflow_job` (queued / completed). Idempotent per job id. */

export type InstallationRecord = {
  id: number;
  agent37KeyCiphertext: string | null;
  maxVms: number;
  allowPublicRepos: boolean;
  enabled: boolean;
};

export type JobStatus = 'starting' | 'running' | 'completed' | 'skipped';

export type JobRecord = {
  jobId: number;
  installationId: number;
  repo: string;
  vmName: string;
  spec: RunnerSpec;
  status: JobStatus;
  skipReason: string | null;
  queuedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  minutes: number | null;
};

export type JobStore = {
  getInstallation(installationId: number): Promise<InstallationRecord | null>;
  countRunningVms(installationId: number): Promise<number>;
  getJob(jobId: number): Promise<JobRecord | null>;
  saveJob(record: JobRecord): Promise<void>;
  updateJob(jobId: number, patch: Partial<JobRecord>): Promise<void>;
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
  };
  agent37For(installation: InstallationRecord): Agent37Port;
  store: JobStore;
  bootstrapScript: string;
  now(): number;
};

export type QueuedEvent = {
  installationId: number | null;
  job: { id: number; labels: string[] };
  repo: string;
  repoIsPublic: boolean;
};

export type QueuedResult =
  | { kind: 'started'; vmName: string; spec: RunnerSpec }
  | { kind: 'already-started'; vmName: string }
  | { kind: 'skipped'; reason: string };

export const vmNameFor = (jobId: number): string => `ci-${jobId}`;

export async function handleQueued(
  deps: ControllerDeps,
  event: QueuedEvent,
): Promise<QueuedResult> {
  const { store } = deps;
  const existing = await store.getJob(event.job.id);
  if (existing !== null && existing.status !== 'skipped' && existing.vmName !== '') {
    return { kind: 'already-started', vmName: existing.vmName };
  }
  if (event.installationId === null) {
    return { kind: 'skipped', reason: 'installation-disabled' };
  }

  const installation = await store.getInstallation(event.installationId);
  const runningVmCount = await store.countRunningVms(event.installationId);
  const decision = decideQueued({
    job: event.job,
    installation:
      installation === null
        ? null
        : {
            enabled: installation.enabled,
            maxVms: installation.maxVms,
            allowPublicRepos: installation.allowPublicRepos,
            agent37Key: installation.agent37KeyCiphertext,
          },
    runningVmCount,
    repoIsPublic: event.repoIsPublic,
  });

  const vmName = vmNameFor(event.job.id);
  const queuedAt = deps.now();

  if (decision.kind === 'skip') {
    await store.saveJob({
      jobId: event.job.id,
      installationId: event.installationId,
      repo: event.repo,
      vmName: '',
      spec: { cpu: 0, mem: 0, disk: 0 },
      status: 'skipped',
      skipReason: decision.reason,
      queuedAt,
      startedAt: null,
      completedAt: null,
      minutes: null,
    });
    return { kind: 'skipped', reason: decision.reason };
  }
  if (installation === null) {
    return { kind: 'skipped', reason: 'installation-disabled' };
  }

  const spec = decision.spec;
  await store.saveJob({
    jobId: event.job.id,
    installationId: event.installationId,
    repo: event.repo,
    vmName,
    spec,
    status: 'starting',
    skipReason: null,
    queuedAt,
    startedAt: null,
    completedAt: null,
    minutes: null,
  });

  const [owner = '', repoName = ''] = event.repo.split('/');
  const jit = await deps.github.generateJitConfig({
    installationId: event.installationId,
    owner,
    repo: repoName,
    name: vmName,
    labels: event.job.labels,
  });
  const agent37 = deps.agent37For(installation);
  const vm = await agent37.createVm({
    name: vmName,
    spec,
    env: { RUNBOX_JIT: jit, RUNBOX_JOB_ID: String(event.job.id) },
    idempotencyKey: `job-${event.job.id}`,
  });

  const encoded = Buffer.from(deps.bootstrapScript, 'utf8').toString('base64');
  const script = await agent37.exec(
    vm.id,
    `echo ${encoded} | base64 -d > /tmp/runbox-bootstrap.sh && chmod 700 /tmp/runbox-bootstrap.sh && bash /tmp/runbox-bootstrap.sh`,
  );
  if (script.exitCode !== 0) {
    throw new Error(`bootstrap failed for ${vmName}: ${script.stderr.slice(0, 500)}`);
  }

  await store.updateJob(event.job.id, { status: 'running', startedAt: deps.now() });
  return { kind: 'started', vmName, spec };
}

export type CompletedEvent = {
  installationId: number | null;
  job: { id: number; startedAt: string | null; completedAt: string | null };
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

export async function handleCompleted(
  deps: ControllerDeps,
  event: CompletedEvent,
): Promise<CompletedResult> {
  const { store } = deps;
  if (event.installationId === null) return { kind: 'skipped', reason: 'installation-disabled' };
  const installation = await store.getInstallation(event.installationId);
  if (installation === null) return { kind: 'skipped', reason: 'installation-disabled' };

  const vmName = vmNameFor(event.job.id);
  const record = await store.getJob(event.job.id);
  const agent37 = deps.agent37For(installation);

  const vms = await agent37.listVms({ prefix: vmName });
  const vm = vms.find((candidate) => candidate.name === vmName);
  if (vm !== undefined) {
    try {
      await agent37.deleteVm(vm.id);
    } catch (error) {
      throw new Error(`delete ${vmName} failed: ${(error as Error).message}`);
    }
  }

  const recordStartedAt = record?.startedAt ?? null;
  const minutes = minutesBetween(
    event.job.startedAt ??
      (recordStartedAt === null ? null : new Date(recordStartedAt).toISOString()),
    event.job.completedAt,
    deps.now(),
  );
  if (record !== null) {
    await store.updateJob(event.job.id, {
      status: 'completed',
      completedAt: deps.now(),
      minutes,
    });
  }
  return { kind: 'deleted', vmName, minutes };
}
