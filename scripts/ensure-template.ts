/**
 * Brings the Agent37 runner template in line with the pinned image. It runs as part of `build`
 * (before `next build`), so a deploy never goes live with a template it could not set, and it can
 * be run by hand for a first manual setup.
 *
 * Needs RUNBOX_TEMPLATE and AGENT37_API_KEY, and RUNBOX_REGISTRY_AUTH when the image is private. With no AGENT37_API_KEY (repo CI, a local build
 * without secrets) it skips with one log line; every other failure exits non-zero.
 */
import { createAgent37Client } from '../src/agent37/client';
import { parseRegistryAuth } from '../src/core/registry-auth';
import { RUNNER_IMAGE } from '../src/runner/image';
import { ensureTemplate } from '../src/service/ensure-template';

const apiKey = process.env.AGENT37_API_KEY;
if (apiKey === undefined || apiKey.trim() === '') {
  console.log('ensure-template: AGENT37_API_KEY not set, skipping template sync');
  process.exit(0);
}

const name = process.env.RUNBOX_TEMPLATE?.trim();
if (name === undefined || name === '') {
  console.error('ensure-template: RUNBOX_TEMPLATE is not set');
  process.exit(1);
}

try {
  const registryAuth = parseRegistryAuth(process.env.RUNBOX_REGISTRY_AUTH);
  const client = createAgent37Client({ apiKey, template: name, registryAuth });
  const result = await ensureTemplate(client, name, RUNNER_IMAGE);
  console.log(
    `ensure-template: ${name} ${result.kind} at ${String(result.template.imageRef)} revision=${String(result.template.revision ?? '?')}`,
  );
} catch (error) {
  console.error(`ensure-template: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
