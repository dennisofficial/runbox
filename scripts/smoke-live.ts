/**
 * Live smoke check against Agent37: create one VM with metadata, read the metadata back through
 * the list call, prove docker, download the pinned runner, print timings, delete the VM in a
 * finally block and confirm with a list call.
 *
 * Usage: AGENT37_API_KEY=... bun scripts/smoke-live.ts
 * Never prints the key. Names the VM runbox-smoke-<timestamp>.
 */
import { createAgent37Client } from '../src/agent37/client';
import { DEFAULT_SPEC } from '../src/core/label';
import { BOOTSTRAP_SCRIPT } from '../src/runner/bootstrap';

const apiKey = process.env.AGENT37_API_KEY;
if (apiKey === undefined || apiKey === '') {
  console.error('AGENT37_API_KEY is required');
  process.exit(1);
}

const started = Date.now();
const stamp = Date.now();
const name = `runbox-smoke-${stamp}`;
const metadata = {
  runbox: '1',
  job_id: String(stamp),
  repo: 'smoke/smoke',
  installation_id: '0',
};
const client = createAgent37Client({ apiKey });
const elapsed = (): string => `${((Date.now() - started) / 1000).toFixed(2)}s`;

let vmId: string | null = null;
let metadataRoundTrips = false;
try {
  const created = await client.createVm({
    name,
    spec: DEFAULT_SPEC,
    env: {},
    metadata,
    idempotencyKey: name,
  });
  vmId = created.id;
  console.log(`create  ${name} id=${created.id} status=${created.status} at ${elapsed()}`);

  const listed = (await client.listVms({ prefix: 'runbox-' })).find((vm) => vm.name === name);
  if (listed === undefined) throw new Error(`list did not return ${name}`);
  metadataRoundTrips = JSON.stringify(listed.metadata) === JSON.stringify(metadata);
  console.log(
    `list    metadata=${JSON.stringify(listed.metadata)} round_trips=${metadataRoundTrips} at ${elapsed()}`,
  );
  if (!metadataRoundTrips) throw new Error('metadata did not round-trip through the list call');

  const docker = await client.exec(
    created.id,
    `for i in $(seq 1 90); do docker info --format '{{.ServerVersion}}' 2>/dev/null && exit 0; sleep 1; done; exit 1`,
  );
  console.log(`docker  exit=${docker.exitCode} version=${docker.stdout.trim()} at ${elapsed()}`);
  if (docker.exitCode !== 0) throw new Error(`docker info failed: ${docker.stderr.trim()}`);

  const encoded = Buffer.from(BOOTSTRAP_SCRIPT, 'utf8').toString('base64');
  const prepare = await client.exec(
    created.id,
    `echo ${encoded} | base64 -d > /tmp/runbox-bootstrap.sh && chmod 700 /tmp/runbox-bootstrap.sh && RUNBOX_PREPARE_ONLY=1 bash /tmp/runbox-bootstrap.sh`,
  );
  console.log(
    `runner  exit=${prepare.exitCode} ${prepare.stdout.trim()} at ${elapsed()}${prepare.stderr.trim() === '' ? '' : ` stderr=${prepare.stderr.trim().slice(0, 300)}`}`,
  );
  if (prepare.exitCode !== 0) throw new Error('runner prepare failed');
} finally {
  if (vmId !== null) {
    await client.deleteVm(vmId);
    const remaining = (await client.listVms({ prefix: 'runbox-' })).filter(
      (vm) => vm.name === name,
    );
    console.log(
      `delete  ${name} id=${vmId} at ${elapsed()} remaining_with_name=${remaining.length}`,
    );
  }
}
console.log(`metadata_round_trips=${metadataRoundTrips}`);
