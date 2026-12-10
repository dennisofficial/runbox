/**
 * End-to-end smoke for the warm pool against the private test repo: create one pool VM from a
 * temporary template the way reconcile does (boot, stop), dispatch a real workflow to the repo,
 * then claim the pool VM through the controller's own claim path (`handleQueued`) and record the
 * time from claim start to runner online, job started and job finished.
 *
 * The job must PASS. Every wait has a deadline and cleanup runs in a `finally`, so a stuck boot
 * fails fast and leaves nothing behind (VM, runner, template, workflow).
 *
 * Run: AGENT37_API_KEY=... bun scripts/smoke-pool-job.ts \
 *        --template runbox-smoke-pooljob [--image sha256:...]
 * Never prints the Agent37 key or the JIT config. Only `runbox-smoke-*` names are created.
 */
import { Agent37Error, createAgent37Client } from '../src/agent37/client';
import { DEFAULT_SPEC } from '../src/core/label';
import { BOOTSTRAP_SCRIPT } from '../src/runner/bootstrap';
import { RUNNER_IMAGE } from '../src/runner/image';
import { type ControllerDeps, handleQueued } from '../src/service/on-workflow-job';

const OWNER = 'dennisofficial';
const REPO = 'runbox-spike-hijbt5';
const WORKFLOW_FILE = 'runbox-pool-smoke.yml';
const RUN_LABELS = ['self-hosted', 'runbox'];
/** A fixed app id only this smoke uses, so the controller sees just the VM it created. */
const SMOKE_APP_ID = 999001;

const ONLINE_DEADLINE_MS = 180_000;
const STARTED_DEADLINE_MS = 240_000;
const FINISH_DEADLINE_MS = 15 * 60_000;
const POLL_MS = 4_000;

const WORKFLOW = `name: runbox-pool-smoke
on: workflow_dispatch
jobs:
  smoke:
    runs-on: [self-hosted, runbox]
    steps:
      - uses: actions/checkout@v4
      - name: node
        run: node --version
      - name: docker
        run: docker run --rm hello-world
      - name: network and postgres
        run: |
          docker network create t
          docker run -d --network t --name pg -e POSTGRES_PASSWORD=x postgres:17-alpine
          sleep 5
          docker exec pg pg_isready -U postgres
      - name: cache restore
        uses: actions/cache@v4
        with:
          path: .smoke-cache
          key: runbox-smoke-\${{ runner.os }}-\${{ github.run_id }}
      - name: cache populate
        run: mkdir -p .smoke-cache && date > .smoke-cache/stamp.txt
`;

const valueAfter = (argv: readonly string[], flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  return value?.startsWith('-') === false ? value : undefined;
};

const apiKey = process.env.AGENT37_API_KEY;
if (apiKey === undefined || apiKey === '') throw new Error('AGENT37_API_KEY missing');
const template = valueAfter(process.argv, '--template') ?? 'runbox-smoke-pooljob';
// Accept a full image ref or a bare `sha256:...` digest; a bare digest joins the pinned repo.
const imageRepo = RUNNER_IMAGE.split('@')[0] ?? RUNNER_IMAGE;
const rawImage = valueAfter(process.argv, '--image') ?? RUNNER_IMAGE;
const image = rawImage.startsWith('sha256:') ? `${imageRepo}@${rawImage}` : rawImage;
const digest = image.split('@')[1] ?? image;
const shortImage = digest.replace('sha256:', '').slice(0, 12);

const tokenReply = Bun.spawnSync(['gh', 'auth', 'token']);
const token = tokenReply.stdout.toString().trim();
if (!tokenReply.success || token === '') throw new Error('gh auth token failed (need gh login)');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const at = (from: number): string => `${((Date.now() - from) / 1000).toFixed(1)}s`;
const uniq = `${Date.now()}`;

// --- GitHub REST (token auth, not the App) -------------------------------------------------
type Reply = { status: number; body: unknown };

const gh = async (method: string, path: string, body?: unknown): Promise<Reply> => {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'runbox-smoke',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
};

const ensureWorkflow = async (): Promise<void> => {
  const path = `/repos/${OWNER}/${REPO}/contents/.github/workflows/${WORKFLOW_FILE}`;
  const existing = await gh('GET', path);
  const sha = existing.status === 200 ? (existing.body as { sha: string }).sha : undefined;
  const put = await gh('PUT', path, {
    message: 'chore: add runbox pool smoke workflow',
    content: Buffer.from(WORKFLOW, 'utf8').toString('base64'),
    branch: 'main',
    ...(sha === undefined ? {} : { sha }),
  });
  if (put.status !== 200 && put.status !== 201) throw new Error(`workflow put ${put.status}`);
  // Actions indexes a newly committed workflow after a short delay; a dispatch 404s until it does.
  await poll('workflow active', 90_000, 3_000, async () => {
    const reply = await gh('GET', `/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW_FILE}`);
    return reply.status === 200 ? true : null;
  });
  console.log(`workflow ${sha === undefined ? 'created' : 'updated'} and active`);
};

const deleteWorkflow = async (): Promise<string> => {
  const path = `/repos/${OWNER}/${REPO}/contents/.github/workflows/${WORKFLOW_FILE}`;
  const existing = await gh('GET', path);
  if (existing.status !== 200) return 'absent';
  const done = await gh('DELETE', path, {
    message: 'chore: remove runbox pool smoke workflow',
    sha: (existing.body as { sha: string }).sha,
    branch: 'main',
  });
  return String(done.status);
};

const dispatch = async (): Promise<number> => {
  await poll('dispatch accepted', 90_000, 3_000, async () => {
    const sent = await gh(
      'POST',
      `/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
      { ref: 'main' },
    );
    return sent.status === 204 ? true : null;
  });
  const since = Date.now() - 5_000;
  const runId = await poll('dispatched run', 60_000, POLL_MS, async () => {
    const reply = await gh(
      'GET',
      `/repos/${OWNER}/${REPO}/actions/runs?event=workflow_dispatch&per_page=10`,
    );
    const runs = (
      reply.body as { workflow_runs: Array<{ id: number; created_at: string; name: string }> }
    ).workflow_runs;
    const run = runs.find(
      (r) => r.name === 'runbox-pool-smoke' && Date.parse(r.created_at) >= since,
    );
    return run === undefined ? null : run.id;
  });
  console.log(`dispatched run ${runId}`);
  return runId;
};

type Job = {
  id: number;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
};

const runJobs = async (runId: number): Promise<Job[]> => {
  const reply = await gh('GET', `/repos/${OWNER}/${REPO}/actions/runs/${runId}/jobs?per_page=20`);
  return (reply.body as { jobs: Job[] }).jobs;
};

const runners = async (): Promise<Array<{ id: number; name: string; status: string }>> => {
  const reply = await gh('GET', `/repos/${OWNER}/${REPO}/actions/runners?per_page=100`);
  return (reply.body as { runners: Array<{ id: number; name: string; status: string }> }).runners;
};

const generateJit = async (name: string, labels: string[]): Promise<string> => {
  const reply = await gh('POST', `/repos/${OWNER}/${REPO}/actions/runners/generate-jitconfig`, {
    name,
    runner_group_id: 1,
    labels,
    work_folder: '_work',
  });
  if (reply.status !== 201 && reply.status !== 200) throw new Error(`jit ${reply.status}`);
  return (reply.body as { encoded_jit_config: string }).encoded_jit_config;
};

/** Polls `fn` until it returns a value or the deadline passes; a thrown error counts as not ready. */
async function poll<T>(
  label: string,
  deadlineMs: number,
  intervalMs: number,
  fn: () => Promise<T | null>,
): Promise<T> {
  const end = Date.now() + deadlineMs;
  for (;;) {
    const value = await fn().catch(() => null);
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`${label} not ready within ${deadlineMs / 1000}s`);
    await sleep(intervalMs);
  }
}

const client = createAgent37Client({ apiKey, template });
let vmId: string | null = null;
let vmName = '';
let runId: number | null = null;

const deleteTemplate = async (): Promise<number> => {
  const response = await fetch(
    `https://api.agent37.com/v1/templates/${encodeURIComponent(template)}`,
    { method: 'DELETE', headers: { authorization: `Bearer ${apiKey}` } },
  );
  return response.status;
};

const dumpLog = async (): Promise<void> => {
  if (vmId === null) return;
  try {
    const log = await client.exec(
      vmId,
      'tail -60 /var/log/runbox-runner.log 2>/dev/null; echo ---bootstrap---; tail -30 /var/log/runbox-bootstrap*.log 2>/dev/null',
    );
    console.log(`--- VM log ---\n${log.stdout}\n${log.stderr}`);
  } catch (error) {
    console.log(`vm log unavailable: ${(error as Error).message}`);
  }
};

try {
  const existing = await client.getTemplate(template);
  if (existing === null) {
    try {
      await client.createTemplate({ name: template, imageRef: image });
    } catch (error) {
      // A killed prior run's create can finish server-side: the template exists but is not
      // visible to the pre-check yet. Treat the conflict as "done" and pin the image by update.
      if (!(error instanceof Agent37Error) || error.status !== 409) throw error;
      await client.updateTemplate({ name: template, imageRef: image });
    }
  } else {
    await client.updateTemplate({ name: template, imageRef: image });
  }
  console.log(`template ${template} -> ${shortImage}`);

  vmName = `runbox-smoke-pooljob-${uniq}`;
  const created = await client.createVm({
    name: vmName,
    spec: DEFAULT_SPEC,
    type: 'vm',
    env: {},
    metadata: {
      runbox: '1',
      app_id: String(SMOKE_APP_ID),
      pool: '1',
      label: 'runbox',
      image,
      state: 'booting',
    },
    idempotencyKey: vmName,
  });
  vmId = created.id;
  console.log(`pool vm ${vmName} id=${created.id}`);

  const bootStart = Date.now();
  await poll('pool docker', 180_000, 3_000, async () => {
    const result = await client
      .exec(created.id, 'docker info --format {{.ServerVersion}}', { timeoutMs: 8_000 })
      .catch(() => ({ exitCode: 1 }));
    return result.exitCode === 0 ? true : null;
  });
  console.log(`pool vm docker ready at ${at(bootStart)}`);

  await client.stopVm(created.id);
  await poll('pool stopped', 120_000, 3_000, async () => {
    const vm = (await client.listVms({ prefix: 'runbox-' })).find((c) => c.id === created.id);
    return vm?.status === 'stopped' ? true : null;
  });
  console.log('pool vm stopped');

  await ensureWorkflow();
  runId = await dispatch();

  const deps: ControllerDeps = {
    github: {
      generateJitConfig: async ({ name, labels }) => generateJit(name, labels),
      isForkRun: async () => false,
    },
    agent37: client,
    settings: {
      maxVms: 50,
      allowPublicRepos: false,
      appId: SMOKE_APP_ID,
      pool: [],
      image,
      perfShare: 0,
    },
    bootstrapScript: BOOTSTRAP_SCRIPT,
    ensureTemplate: async () => undefined,
    now: () => Date.now(),
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  const claimStart = Date.now();
  const claim = await handleQueued(deps, {
    installationId: 0,
    job: { id: Number(uniq), labels: RUN_LABELS },
    repo: `${OWNER}/${REPO}`,
    repoIsPublic: false,
    runId,
  });
  if (claim.kind !== 'started')
    throw new Error(`claim kind ${claim.kind}: ${JSON.stringify(claim)}`);
  if (claim.vmName !== vmName) throw new Error(`claim used ${claim.vmName}, not the pool VM`);
  console.log(`claimed ${claim.vmName} at ${at(claimStart)}`);

  const onlineAt = await poll('runner online', ONLINE_DEADLINE_MS, POLL_MS, async () => {
    const runner = (await runners()).find((r) => r.name === vmName);
    return runner?.status === 'online' ? Date.now() : null;
  });
  console.log(`runner online at ${at(claimStart)}`);

  const job = await poll('job started', STARTED_DEADLINE_MS, POLL_MS, async () => {
    const found = (await runJobs(runId as number)).find((j) => j.started_at !== null);
    return found ?? null;
  });
  console.log(`job started at ${at(claimStart)}`);

  const done = await poll('job finished', FINISH_DEADLINE_MS, POLL_MS, async () => {
    const found = (await runJobs(runId as number)).find((j) => j.id === job.id);
    return found?.status === 'completed' ? found : null;
  });

  const startedMs = done.started_at === null ? onlineAt : Date.parse(done.started_at);
  const finishedMs = done.completed_at === null ? Date.now() : Date.parse(done.completed_at);
  // The runner can pick the job between two polls, so job.started_at may precede when we first
  // saw it online; clamp so the phase durations read as non-negative.
  const onlineToStarted = Math.max(0, startedMs - onlineAt);
  console.log(
    `RESULT template=${template} image=${shortImage} ` +
      `claim_to_online=${((onlineAt - claimStart) / 1000).toFixed(1)}s ` +
      `online_to_started=${(onlineToStarted / 1000).toFixed(1)}s ` +
      `started_to_finished=${((finishedMs - startedMs) / 1000).toFixed(1)}s ` +
      `conclusion=${done.conclusion}`,
  );
  if (done.conclusion !== 'success') {
    await dumpLog();
    throw new Error(`job conclusion ${done.conclusion}`);
  }
} catch (error) {
  console.error(`SMOKE FAILED: ${(error as Error).message}`);
  await dumpLog();
  process.exitCode = 1;
} finally {
  if (runId !== null) {
    await gh('POST', `/repos/${OWNER}/${REPO}/actions/runs/${runId}/cancel`).catch(() => undefined);
  }
  if (vmName !== '') {
    const runner = (await runners().catch(() => [])).find((r) => r.name === vmName);
    if (runner !== undefined) {
      await gh('DELETE', `/repos/${OWNER}/${REPO}/actions/runners/${runner.id}`).catch(
        () => undefined,
      );
      console.log(`deleted runner ${runner.id}`);
    }
  }
  if (vmId !== null) {
    const result = await client
      .deleteVm(vmId)
      .then(() => 'ok')
      .catch((e) => (e as Error).message);
    console.log(`deleted vm ${vmId} ${result}`);
  }
  console.log(`deleted workflow status=${await deleteWorkflow().catch(() => 'error')}`);
  console.log(`deleted template status=${await deleteTemplate().catch(() => 'error')}`);
}
