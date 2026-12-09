/**
 * One-shot GitHub App registration through the App manifest flow. A company runs this once per
 * deployment: it serves a form, GitHub creates the App, and the credentials land in OUT_FILE.
 *
 * Usage:
 *   PORT=3000 PUBLIC_URL=https://runbox.example.com \
 *   WEBHOOK_URL=https://runbox.example.com/api/github/webhook \
 *   APP_NAME=runbox OUT_FILE=/tmp/runbox-app.json bun run register-app
 *
 * Never prints the pem, the client secret or the callback code. Logs only the app id and slug.
 */
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import {
  buildManifest,
  checkState,
  loadRegisterEnv,
  manifestTargetUrl,
} from '../src/register/manifest';

const env = loadRegisterEnv();
const state = randomBytes(16).toString('hex');
const manifest = buildManifest({
  appName: env.appName,
  webhookUrl: env.webhookUrl,
  publicUrl: env.publicUrl,
});
const target = manifestTargetUrl(env.githubOrg);

const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const html = (body: string): Response =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

const indexPage = (): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Create GitHub App</title></head>
<body>
<h1>Create the ${escapeHtml(env.appName)} GitHub App</h1>
<form id="create" action="${escapeHtml(target)}" method="post">
  <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
  <input type="hidden" name="state" value="${state}">
  <button type="submit">Create GitHub App</button>
</form>
</body>
</html>`;

const conversionsSchema = z.object({
  id: z.number(),
  slug: z.string(),
  html_url: z.string(),
  pem: z.string(),
  webhook_secret: z.string(),
  client_id: z.string(),
  client_secret: z.string(),
});

async function handleCallback(url: URL): Promise<Response> {
  if (!checkState(state, url.searchParams.get('state'))) {
    return new Response('state mismatch', { status: 400 });
  }
  const code = url.searchParams.get('code');
  if (code === null || code === '') {
    return new Response('missing code', { status: 400 });
  }

  const response = await fetch(
    `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
    {
      method: 'POST',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'runbox-register-app' },
    },
  );
  if (!response.ok) {
    console.error(`conversion failed: HTTP ${response.status}`);
    return new Response('GitHub rejected the conversion', { status: 502 });
  }

  const data = conversionsSchema.parse(await response.json());
  const credentials = {
    id: data.id,
    slug: data.slug,
    html_url: data.html_url,
    pem: data.pem,
    webhook_secret: data.webhook_secret,
    client_id: data.client_id,
    client_secret: data.client_secret,
  };
  await writeFile(env.outFile, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });

  console.log(`app created id=${data.id} slug=${data.slug}`);
  setTimeout(() => process.exit(0), 3000);
  return html(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>App created</title></head>
<body>
<h1>App created</h1>
<p>Credentials written to ${escapeHtml(env.outFile)}.</p>
<p><a href="${escapeHtml(data.html_url)}/installations/new">Install the App</a></p>
</body>
</html>`);
}

Bun.serve({
  port: env.port,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/') return html(indexPage());
    if (request.method === 'GET' && url.pathname === '/callback') return handleCallback(url);
    return new Response('not found', { status: 404 });
  },
});

console.log(`register-app listening on port ${env.port}; open ${env.publicUrl}/`);
