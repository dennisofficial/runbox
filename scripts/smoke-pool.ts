/**
 * Live smoke for the warm pool against a temporary template, using only `runbox-smoke-*` names.
 *
 * Creates one pool VM from the full runner image, boots it, stops it, then claims it the way a job
 * does (start, wait for exec, win the claim directory, run the bootstrap in prepare-only mode) and
 * prints the time from the claim start to `RUNBOX_PREPARE_OK`. Deletes the VM and the template in
 * `finally` and lists the account to confirm nothing is left behind.
 *
 * Run: AGENT37_API_KEY=... bun scripts/smoke-pool.ts
 */
import { BOOTSTRAP_SCRIPT } from '../src/runner/bootstrap';

const apiKey = process.env.AGENT37_API_KEY;
if (apiKey === undefined || apiKey === '') throw new Error('AGENT37_API_KEY missing');

const API = 'https://api.agent37.com/v1';
const TEMPLATE = 'runbox-smoke-pool';
const IMAGE =
  'ghcr.io/dennisofficial/runbox-runner@sha256:99f85eb74bc4dbc0b1a595d16f02388cc3e3eac96a791e1ab8a7600ef3af7ad2';
const CLAIM_DIR = '/root/.runbox-claim';

const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (from: number): string => `${((Date.now() - from) / 1000).toFixed(1)}s`;

type Reply = { status: number; body: { id?: string; status?: string; data?: unknown } | null };

const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
};

const exec = (id: string, command: string) =>
  call('POST', `/instances/${id}/exec`, { command, timeout: 300 });

const waitForExec = async (id: string): Promise<void> => {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const reply = await exec(id, 'true').catch(() => null);
    if (reply?.status === 200 && (reply.body as { exit_code?: number } | null)?.exit_code === 0)
      return;
    await sleep(500);
  }
  throw new Error('exec never answered');
};

const waitFor = async (label: string, check: () => Promise<boolean>): Promise<void> => {
  for (let attempt = 0; attempt < 480; attempt += 1) {
    if (await check()) return;
    await sleep(500);
  }
  throw new Error(`${label} not ready`);
};

const dockerReady = async (id: string): Promise<boolean> => {
  const reply = await exec(id, 'docker info --format {{.ServerVersion}}').catch(() => null);
  return reply?.status === 200 && (reply.body as { exit_code?: number } | null)?.exit_code === 0;
};

const prepareCommand = (): string => {
  const b64 = Buffer.from(BOOTSTRAP_SCRIPT, 'utf8').toString('base64');
  return `echo ${b64} | base64 -d > /tmp/runbox-bootstrap.sh && chmod 700 /tmp/runbox-bootstrap.sh && RUNBOX_PREPARE_ONLY=1 bash /tmp/runbox-bootstrap.sh`;
};

const listSmoke = async (): Promise<Array<{ id: string; name: string; status: string }>> => {
  const reply = await call('GET', '/instances?limit=200');
  const data = (reply.body as { data?: Array<{ id: string; name: string; status: string }> } | null)
    ?.data;
  return (data ?? []).filter((instance) => instance.name?.startsWith('runbox-smoke'));
};

const templateExists = async (): Promise<boolean> =>
  (await call('GET', `/templates/${TEMPLATE}`)).status === 200;

if (!(await templateExists())) {
  const created = await call('POST', '/templates', { name: TEMPLATE, image_ref: IMAGE });
  console.log(`template create ${created.status}`);
}

const name = `runbox-smoke-pool-${Date.now()}`;
let id = '';
try {
  const bootStart = Date.now();
  const vm = await call('POST', '/instances', {
    template: TEMPLATE,
    type: 'vm',
    region: 'us',
    name,
    resources: { cpu: 4, memory: 8, disk: 30 },
    auto_sleep: false,
    network: 'allow-all',
    metadata: { runbox: '1', pool: '1', smoke: '1' },
  });
  id = vm.body?.id ?? '';
  console.log(`create ${name} ${String(vm.body?.status)} at ${seconds(bootStart)}`);
  await waitFor('docker', () => dockerReady(id));
  console.log(`first boot docker ready at ${seconds(bootStart)}`);

  await call('POST', `/instances/${id}/stop`);
  await waitFor('stopped', async () => {
    const found = (await listSmoke()).find((instance) => instance.id === id);
    return found?.status === 'stopped';
  });
  console.log(`stopped at ${seconds(bootStart)}`);

  const claimStart = Date.now();
  await call('POST', `/instances/${id}/start`);
  await waitForExec(id);
  const claim = await exec(id, `mkdir ${CLAIM_DIR}`);
  if ((claim.body as { exit_code?: number } | null)?.exit_code !== 0)
    throw new Error('lost the claim');
  console.log(`claimed at ${seconds(claimStart)}`);

  const prepared = await exec(id, prepareCommand());
  const stdout = (prepared.body as { stdout?: string } | null)?.stdout ?? '';
  if (!stdout.includes('RUNBOX_PREPARE_OK')) {
    const stderr = (prepared.body as { stderr?: string } | null)?.stderr ?? '';
    throw new Error(`prepare did not finish: ${stderr.slice(0, 500)}`);
  }
  console.log(`POOL CLAIM -> RUNNER PREPARE READY: ${seconds(claimStart)}`);
} finally {
  if (id !== '') {
    console.log(`delete vm ${(await call('DELETE', `/instances/${id}`)).status}`);
  }
  console.log(`delete template ${(await call('DELETE', `/templates/${TEMPLATE}`)).status}`);
  const leftover = await listSmoke();
  console.log(
    `leftover runbox-smoke VMs: ${leftover.length === 0 ? 'none' : leftover.map((vm) => vm.name).join(', ')}`,
  );
}
