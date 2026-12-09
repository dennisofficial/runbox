# runbox

GitHub Actions jobs run on one-job [Agent37](https://www.agent37.com) VMs.

A repository installs the runbox GitHub App, writes `runs-on: ci` in a workflow, and runbox starts
a fresh VM for that job, registers one just-in-time runner on it, and deletes the VM when the job
ends. Each installation brings its own Agent37 API key. There is no billing and no shared capacity.

## How it works

```mermaid
flowchart LR
  GH["GitHub workflow_job queued"] --> WH["POST /api/github/webhook"]
  WH --> D{"decideQueued"}
  D -->|start| JIT["generate-jitconfig"]
  JIT --> VM["Agent37 create ci-jobid"]
  VM --> BOOT["exec bootstrap.sh"]
  BOOT --> RUN["one JIT runner takes the job"]
  GH2["workflow_job completed"] --> DEL["Agent37 delete"]
  CRON["cron every minute"] --> REC["reconcile: reap VMs, adopt lost queued jobs"]
```

- A second `queued` event for the same job id does not create a second VM: the job row and the
  `Idempotency-Key: job-<id>` header both guard it.
- The VM is named `ci-<github job id>`.
- Reconcile deletes a VM when its job completed, its job row is missing, it is older than six hours,
  or no runner attached within ten minutes.
- A job with an unsupported or malformed label is skipped and the skip reason is recorded.

## `runs-on` syntax

| Label                       | VM                                  |
| --------------------------- | ----------------------------------- |
| `ci`                        | defaults: 2 vCPU, 8 GB, 30 GB disk   |
| `ci/cpu=4/mem=16/disk=60`   | any order, any subset of the keys    |

The defaults and the limits follow the label spec: cpu 1..16, mem 1..64, disk 10..200. Agent37
accepts only these shape families right now: 2/4, 4/8, 4/16, 4/32, 8/64, so a requested spec maps to
the smallest shape that satisfies it. `ci` (2 vCPU, 8 GB) therefore runs on 4 vCPU / 8 GB.

Treat the runner as ephemeral and untrusted. Do not put Agent37 keys, the GitHub App private key or
long-lived secrets on a runner.

## GitHub App setup

Create one GitHub App and install it on the repositories that need runners.

- Permissions: **Administration: read and write** (JIT runner registration), **Actions: read**,
  **Metadata: read**.
- Webhook event: **Workflow job** (`workflow_job`). Webhook URL: `https://<deployment>/api/github/webhook`.
- Installation rows (Agent37 key, max VMs, allow public repos) are added by the dashboard, which is a
  later slice. Seed a row by hand until then:

```sql
insert into installations (id, account_login, agent37_key_ciphertext, max_vms, allow_public_repos, enabled)
values (<installation id>, '<account>', '<v1:...>', 10, false, true);
```

## Environment

Every value is required. There are no defaults: a missing value is a startup error.

| Variable                  | Meaning                                                             |
| ------------------------- | ------------------------------------------------------------------- |
| `GITHUB_APP_ID`           | GitHub App id                                                       |
| `GITHUB_APP_PRIVATE_KEY`  | App private key (PEM; `\n` escapes are accepted)                    |
| `GITHUB_WEBHOOK_SECRET`   | Webhook signing secret                                              |
| `DATABASE_URL`            | Neon Postgres connection string                                     |
| `RUNBOX_ENCRYPTION_KEY`   | 32 random bytes, base64, for AES-256-GCM over each Agent37 key      |
| `CRON_SECRET`             | Bearer token that Vercel cron sends to `/api/cron/reconcile`        |

Create the encryption key with `openssl rand -base64 32`.

## Dev commands

```bash
bun install
bun test          # bun:test, no network
bunx tsc --noEmit
bun run lint      # biome check .
bun run build     # next build
bun run smoke     # live Agent37 check; needs AGENT37_API_KEY, creates and deletes one VM
```

`bun run smoke` creates `ci-smoke-<timestamp>`, proves docker, downloads and verifies the pinned
runner release, prints timings, and deletes the VM in a `finally` block.

## Layout

| Path                            | Contents                                             |
| ------------------------------- | ---------------------------------------------------- |
| `src/core/label.ts`             | `parseRunsOn`: labels to a runner spec, pure         |
| `src/core/decide.ts`            | `decideQueued`, `decideReap`, pure                   |
| `src/core/crypto.ts`            | AES-256-GCM for installation Agent37 keys            |
| `src/agent37/client.ts`         | Agent37 control-plane client                         |
| `src/github/app.ts`             | webhook verify, installation tokens, JIT, queued jobs |
| `src/runner/bootstrap.sh`       | the script exec'd in the VM (and `bootstrap.ts` copy) |
| `src/service/on-workflow-job.ts`| queued / completed orchestration                     |
| `src/service/reconcile.ts`      | cron orchestration                                   |
| `src/db/schema.ts`, `store.ts`  | Drizzle tables and the store adapter                 |
| `app/api/**`                    | webhook and cron routes                              |
