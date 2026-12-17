/**
 * Live smoke check against Agent37: create one VM from the runbox template, read its metadata
 * back through the list call, prove docker, check the image tools (unzip, zstd, jq) and the
 * pre-installed runner, print timings, delete the VM in a finally block and confirm with a list
 * call.
 *
 * Usage: RUNBOX_TEMPLATE=runbox-runner AGENT37_API_KEY=... bun scripts/smoke-live.ts
 *        (or pass --template runbox-runner)
 * Never prints the key. Names the VM runbox-smoke-<timestamp>.
 */
import { createAgent37Client } from '../src/agent37/client';
import { DEFAULT_SPEC } from '../src/core/label';

const valueAfter = (argv: readonly string[], flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith('-') ? undefined : value;
};

const apiKey = process.env.AGENT37_API_KEY;
if (apiKey === undefined || apiKey === '') {
  console.error('AGENT37_API_KEY is required');
  process.exit(1);
}

const template = valueAfter(process.argv, '--template') ?? process.env.RUNBOX_TEMPLATE?.trim();
if (template === undefined || template === '') {
  console.error('RUNBOX_TEMPLATE (or --template) is required');
  process.exit(1);
}

const started = Date.now();
const stamp = Date.now();
const name = `runbox-smoke-${stamp}`;
const metadata = {
  runbox: '1',
  service: 'runbox',
  job_id: String(stamp),
  repo: 'smoke/smoke',
  installation_id: '0',
};
const client = createAgent37Client({ apiKey, template });
const elapsed = (): string => `${((Date.now() - started) / 1000).toFixed(2)}s`;

let vmId: string | null = null;
let metadataRoundTrips = false;
try {
  const created = await client.createVm({
    name,
    spec: DEFAULT_SPEC,
    type: 'vm',
    env: {},
    metadata,
    idempotencyKey: name,
  });
  vmId = created.id;
  console.log(
    `create   ${name} template=${template} id=${created.id} status=${created.status} at ${elapsed()}`,
  );

  const listed = (await client.listVms({ prefix: 'runbox-' })).find((vm) => vm.name === name);
  if (listed === undefined) throw new Error(`list did not return ${name}`);
  metadataRoundTrips = JSON.stringify(listed.metadata) === JSON.stringify(metadata);
  console.log(
    `list     metadata=${JSON.stringify(listed.metadata)} round_trips=${metadataRoundTrips} at ${elapsed()}`,
  );
  if (!metadataRoundTrips) throw new Error('metadata did not round-trip through the list call');

  const docker = await client.exec(
    created.id,
    `for i in $(seq 1 90); do docker info --format '{{.ServerVersion}}' 2>/dev/null && exit 0; sleep 1; done; exit 1`,
  );
  console.log(`docker   exit=${docker.exitCode} version=${docker.stdout.trim()} at ${elapsed()}`);
  if (docker.exitCode !== 0) throw new Error(`docker info failed: ${docker.stderr.trim()}`);

  const tools = await client.exec(
    created.id,
    `set -e; unzip -v >/dev/null && echo "unzip ok"; zstd --version 2>&1; jq --version; node --version; python3 -m pip --version; gcloud --version | head -1; kubectl version --client --output=yaml | grep gitVersion | head -1; test -x /home/runner/run.sh && echo "runner ok"`,
  );
  console.log(
    `tools    exit=${tools.exitCode} ${tools.stdout.trim().replace(/\n/g, ' | ')} at ${elapsed()}${tools.stderr.trim() === '' ? '' : ` stderr=${tools.stderr.trim().slice(0, 300)}`}`,
  );
  if (tools.exitCode !== 0) throw new Error(`image tool check failed: ${tools.stderr.trim()}`);

  const network = await client.exec(
    created.id,
    `set -e
docker network create runbox-smoke-net >/dev/null
docker run --rm --network runbox-smoke-net hello-world >/dev/null
docker run -d --name runbox-smoke-pg --network runbox-smoke-net -e POSTGRES_PASSWORD=runbox postgres:17-alpine >/dev/null
for i in $(seq 1 60); do docker exec runbox-smoke-pg pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker exec runbox-smoke-pg pg_isready -U postgres
docker rm -f runbox-smoke-pg >/dev/null
docker network rm runbox-smoke-net >/dev/null
echo network-ok`,
  );
  console.log(
    `network  exit=${network.exitCode} ${network.stdout.trim().replace(/\n/g, ' | ')} at ${elapsed()}${network.stderr.trim() === '' ? '' : ` stderr=${network.stderr.trim().slice(0, 300)}`}`,
  );
  if (network.exitCode !== 0)
    throw new Error(`docker network check failed: ${network.stderr.trim()}`);
} finally {
  if (vmId !== null) {
    await client.deleteVm(vmId);
    const remaining = (await client.listVms({ prefix: 'runbox-' })).filter(
      (vm) => vm.name === name,
    );
    console.log(
      `delete   ${name} id=${vmId} at ${elapsed()} remaining_with_name=${remaining.length}`,
    );
  }
}
console.log(`metadata_round_trips=${metadataRoundTrips}`);
