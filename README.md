# runbox

GitHub Actions jobs run on one-job [Agent37](https://www.agent37.com) VMs.

## Purpose

One runbox deployment serves one company. A company deploys its own copy in its own Vercel, registers its own GitHub App, and gives its own Agent37 API key. A repository writes `runs-on: runbox` in a workflow; runbox starts a fresh VM for that job, registers one just-in-time runner on it, and deletes the VM when the job ends.

There is no database, no Redis, no dashboard and no auth. All settings are env. VM state lives in Agent37 instance metadata and job state comes from GitHub.

## Several deployments on one Agent37 account

Several runbox deployments can share one Agent37 account. Each deployment must set a different `GITHUB_APP_ID` and a different `RUNBOX_TEMPLATE`.

- Every VM carries `app_id` in its Agent37 instance metadata. A deployment counts, reaps, adopts and deletes only the VMs whose `app_id` equals its own `GITHUB_APP_ID`. A VM without `app_id`, or with another id, belongs to another deployment and is left alone.
- Each deployment syncs its own template, so each uses its own `RUNBOX_TEMPLATE` name. The company's Agent37 account names a template after its owner: runbox uses `runbox-runner`, the same name as the image at `ghcr.io/dennisofficial/runbox-runner`.

## How it works

```mermaid
flowchart LR
  GH["GitHub workflow_job queued"] --> WH["POST /api/github/webhook: verify, answer 202"]
  WH -->|after the response| D{"decideQueued"}
  D -->|start| JIT["generate-jitconfig"]
  JIT --> VM["Agent37 create runbox-jobid with metadata"]
  VM --> BOOT["exec bootstrap script"]
  BOOT --> RUN["one JIT runner takes the job"]
  GH2["workflow_job completed"] --> DEL["Agent37 delete"]
  DEL -->|was at RUNBOX_MAX_VMS| FILL["start the oldest waiting job"]
  CRON["cron every minute"] --> REC["reconcile: reap VMs, adopt lost queued jobs"]
```

- The webhook verifies the signature, parses the payload and answers `202` at once. The work runs after the response with Next.js `after()`, so GitHub never drops a slow delivery (its limit is 10 seconds). The route sets `maxDuration` to 300 seconds for that work. Each result or error is one log line, `runbox: <action> job=<id> ...`.
- A VM is capacity, not a job. Each matching `queued` job creates one VM named `runbox-<github job id>`, but GitHub gives a queued job to any idle runner with the same labels, so that VM may run another job. The runner name equals the VM name. Instance metadata holds `{ runbox, service, job_id, repo, installation_id, label, app_id }`; `service` is always `runbox`, so a VM on the shared account names its owner; `job_id` is only the job that triggered the VM and `app_id` scopes the VM to this deployment. A VM that reconcile adopts for a job whose trigger VM another job took gets a fresh name, `runbox-<job id>-t<30-second time bucket>`, so it never collides with the busy VM; its metadata `job_id` is still that job's id. Two adopters that race for one job in the same bucket pick the same name, so the second one collides (name check, idempotency key or JIT runner name) instead of making a duplicate VM.
- A second `queued` event for the same job id does not create a second VM: the name lookup and the `Idempotency-Key: runbox-<job id>` header both guard it. A duplicate-create conflict counts as already started. A job whose labels are not `runbox` is skipped before any GitHub or Agent37 call.
- When Agent37 answers `instance_limit_reached` (account memory quota) or `no_capacity`, or `RUNBOX_MAX_VMS` or the repo's cap in `RUNBOX_REPO_MAX_VMS` is reached, the job is deferred: it stays queued on GitHub and reconcile starts it, oldest first, when capacity frees.
- A `completed` event deletes the VM named by `workflow_job.runner_name` (the VM that ran the job); a delete `404` (already gone) is a success. A job cancelled before it got a runner deletes nothing. When the live VMs were at `RUNBOX_MAX_VMS`, or those of the repo at its own cap, before that delete, a job may be waiting for the freed slot, so the same event runs one adopt pass for its installation and starts the oldest waiting job at once. On one warm instance, completions that arrive during a refill share one follow-up refill.
- A queued job whose workflow run comes from a fork is skipped with reason `fork`: runbox never starts a VM for a fork's pull request. The fork check uses the run's head repository when reconcile already has it from the run list, with no extra lookup. Otherwise it reads the run, retrying once; if that still fails, it defers the job (reason `fork-check`) rather than failing the webhook, and the next reconcile decides from the run list.
- Reconcile reads each repo's runner list. It reaps a VM with no registered runner after ten minutes (bootstrap failed, or the webhook was lost), a VM whose runner stayed idle for fifteen minutes (runner deleted first; if GitHub refuses because a job just took it, the VM stays), and any VM older than six hours. A busy runner is never reaped before six hours. Then, per repo and label, it starts a VM only for the deficit of queued jobs over available VMs, oldest first. It polls only repos with a live VM or a `workflow_job` webhook in the last 30 minutes, so its cost tracks active work, not the number of installed repos that are idle; a full scan of every installed repo runs at most every 15 minutes as the safety net for a lost webhook. The installation repo list is cached for 10 minutes and refreshed with `If-None-Match`, so a `304` refresh costs nothing against the rate limit. Each pass logs `requests=<n> remaining=<n>` so an installation close to its budget shows early. A booting VM (no runner registered yet) counts only for the job it was created for, never toward supply for other jobs, because GitHub hands its JIT runner to any matching queued job; an idle registered runner can take any queued job in its group. A job counts as covered only when an available VM carries its id, so a job whose trigger VM is busy running an older job is not covered and gets a fresh, suffixed VM. It lists runs that are `queued` or already `in_progress`, so a still-queued job whose run moved on because a sibling job started is still adopted.
- An adopt pass reads the queued jobs first and the VMs after, so a VM that a webhook made meanwhile covers its job. With no queued runbox job it reads nothing more. It starts at most the free slots (`RUNBOX_MAX_VMS` minus the live VMs, and the same for each repo with a cap), oldest job first, and starts them in parallel (8 at a time); reaping is parallel too. While a job waits for a free slot, the cron run repeats the adopt pass about every 15 seconds, up to 4 passes, and starts no pass after 45 seconds. An Agent37 capacity or quota deferral is not repeated in the same run, because each start registers a new JIT runner. The cron route sets `maxDuration` to 300 seconds.
- The bootstrap starts the runner first. The image entrypoint starts dockerd at boot and the docker shim blocks until the daemon answers, so runner startup never waits on docker; a job that needs docker waits there instead. The JIT config is shredded in the background once the runner is up.

## `runs-on` syntax

| Label                         | VM                                 |
| ----------------------------- | ---------------------------------- |
| `runbox`                      | defaults: 4 vCPU, 8 GB, 30 GB disk |
| `runbox/cpu=4/mem=16/disk=60` | any order, any subset of the keys  |

The defaults and limits: cpu 1..16, mem 1..64, disk 10..200. Agent37 accepts only these shape families: 2/4, 4/8, 4/16, 4/32, 8/64. A requested spec maps to the smallest shape that satisfies it, so `runbox` (4 vCPU, 8 GB) runs on 4 vCPU / 8 GB.

Limits: `RUNBOX_MAX_VMS` caps the number of live `runbox-*` VMs. `RUNBOX_REPO_MAX_VMS` caps them per repo, so one busy repo cannot take every VM: a bare number is the cap of each repo and `owner/repo=<n>` is the cap of one. `4,acme/widgets=8` gives acme/widgets 8 VMs and every other repo 4. Both caps apply. A job above a cap stays queued, and a job of another repo that has room starts before it. `RUNBOX_ALLOW_PUBLIC_REPOS` decides whether jobs from public repositories may run: when it is `false` they are skipped.

Treat the runner as ephemeral and untrusted. Do not put the Agent37 key, the GitHub App private key or long-lived secrets on a runner.

## Deploy a copy

1. Create a Vercel project from this repository. Set every env var below in the project.
2. Register a GitHub App and install it on the repositories that need runners. Set the App id and private key as `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`.
   - Permissions: **Administration: read and write** (JIT runner registration, runner list and delete), **Actions: read** (queued jobs and fork check), **Metadata: read**.
   - Webhook event: **Workflow job** (`workflow_job`). Webhook URL: `https://<deployment>/api/github/webhook`. Set `GITHUB_WEBHOOK_SECRET` to the App's webhook secret.
3. Set `AGENT37_API_KEY` to the company's Agent37 workspace key. Set `RUNBOX_TEMPLATE` to the Agent37 template built from the runner image (see [Runner image and template](#runner-image-and-template)).
4. Add a Vercel cron for `GET /api/cron/reconcile` every minute (already in `vercel.json`). Set `CRON_SECRET`; Vercel sends it as the bearer token.
5. In a workflow, use `runs-on: runbox`.

## Runner image and template

VMs boot from an Agent37 template built from `image/`. The image carries the apt command-line tools an `ubuntu-24.04` job expects, Node.js 22 and Python 3 with pip and venv, the Google Cloud CLI and kubectl, Docker (Engine, Compose, buildx), git, git-lfs, gh, and the GitHub runner pre-installed at `/home/runner`. A `runner` user has passwordless sudo and the docker group. Other language toolchains (Java, .NET, Ruby) are not baked in; jobs install them with setup actions.

One image serves every deployment and every repository: a project does not get its own. A job that needs another system package installs it with `sudo apt-get update && sudo apt-get install -y <package>`. The image keeps only the Ubuntu and git apt sources: the build removes the ones it installed gh, Node, gcloud and kubectl from, because one expired vendor key fails every `apt-get update`.

The image also bakes a runner tool cache so setup actions resolve locally. `image/Dockerfile` unpacks the latest Node 22.x and Node 24.x into `/opt/hostedtoolcache/node/<version>/x64` (the layout `@actions/tool-cache` expects, with the `x64.complete` marker) and installs the latest stable Bun at `/usr/local/bin/bun` with a `bunx` symlink. `bootstrap.sh` symlinks each baked tool into the disk tool cache before the runner starts, so `actions/setup-node` with `node-version: 22` or `24` finds it with no download, and a job can run `bun` without a setup step. The system Node 22 shown above stays the default `node`. The versions are resolved and sha256-verified at build time; rebuild the image to pick up newer releases.

`.github/workflows/image.yml` builds `image/` and pushes `ghcr.io/dennisofficial/runbox-runner` (`sha-<short>` and `latest`) on a push to `main` that touches `image/**`, or on `workflow_dispatch`. The workflow needs no Agent37 key.

The deployment pins the image by digest in one place, `src/runner/image.ts` (`RUNNER_IMAGE`). A new image lands as a PR that updates that digest.

The template is kept in step with that digest automatically. `scripts/ensure-template.ts` runs at the start of `build`, before `next build`: it reads the template, creates it when missing, patches it when its image differs from `RUNNER_IMAGE`, and reads it back. A failure fails the build, so a deploy never goes live with a template it could not set. It needs `RUNBOX_TEMPLATE` and `AGENT37_API_KEY` at build time; when `AGENT37_API_KEY` is absent (repo CI, a local build without secrets) it skips with one log line. If a VM create later fails because the template is missing, the controller runs the same ensure once and retries the create once.

Run it by hand for a first setup:

```bash
AGENT37_API_KEY=... RUNBOX_TEMPLATE=runbox-runner bun run ensure-template
```

Set `RUNBOX_TEMPLATE` to that template name in the deployment. A stock template also works (the VM then downloads the runner), but the image removes the ~34 s download from each cold start and supplies tools such as `unzip` that a job expects at the command line.

To rename a deployment's template, set `RUNBOX_TEMPLATE` to the new name and redeploy: the `build` step creates the new template from the pinned image before `next build`, so no VM is ever created against a name the account lacks. VMs already running on the old template keep working; runbox finds and deletes them by VM name and metadata, not by template, so the old template can be removed from Agent37 once no VM from it is live.

## Register the GitHub App

`scripts/register-app.ts` runs the GitHub App manifest flow once per deployment. It serves a form, GitHub creates the App with the right permissions and webhook, and the credentials are written to `OUT_FILE` with mode `0600`.

```bash
PORT=3000 \
PUBLIC_URL=https://<deployment> \
WEBHOOK_URL=https://<deployment>/api/github/webhook \
APP_NAME=runbox \
OUT_FILE=/tmp/runbox-app.json \
bun run register-app
```

Open `PUBLIC_URL/` and click **Create GitHub App**, then install it on the repositories that need runners. For an organization App, set `GITHUB_ORG` to the org name. The script writes `{ id, slug, html_url, pem, webhook_secret, client_id, client_secret }`: set `GITHUB_APP_ID` from `id`, `GITHUB_APP_PRIVATE_KEY` from `pem` and `GITHUB_WEBHOOK_SECRET` from `webhook_secret`, then delete the file.

## Environment

Every value is required unless the row says optional. There are no other defaults: a missing required value is a startup error.

| Variable                    | Meaning                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `GITHUB_APP_ID`             | GitHub App id                                                                                                 |
| `GITHUB_APP_PRIVATE_KEY`    | App private key (PEM; `\n` escapes are accepted)                                                              |
| `GITHUB_WEBHOOK_SECRET`     | Webhook signing secret                                                                                        |
| `AGENT37_API_KEY`           | Agent37 workspace API key                                                                                     |
| `RUNBOX_TEMPLATE`           | Agent37 template the VMs boot from (the runner image), named `runbox-runner` for this deployment              |
| `RUNBOX_REGISTRY_AUTH`      | Optional: `username:token` to pull a private runner image; on GHCR a classic token with `read:packages`       |
| `RUNBOX_MAX_VMS`            | Positive integer cap on live `runbox-*` VMs                                                                   |
| `RUNBOX_REPO_MAX_VMS`       | Optional: caps per repo under `RUNBOX_MAX_VMS`, e.g. `6` or `4,owner/repo=8`; unset = no cap per repo         |
| `RUNBOX_PERF_MODE`          | Optional: `always`, `schedule` or `off` for the VM type of a new VM; unset = `off`                            |
| `RUNBOX_PERF_SCHEDULE`      | Window for `schedule` mode: `<days> <HH:MM>-<HH:MM> <IANA zone>`, e.g. `Mon-Fri 08:00-19:00 America/New_York` |
| `RUNBOX_ALLOW_PUBLIC_REPOS` | `true` or `false`: may jobs from public repositories run                                                      |
| `CRON_SECRET`               | Bearer token that Vercel cron sends to `/api/cron/reconcile`                                                  |

## Dev commands

```bash
bun install
bun test          # bun:test, no network
bunx tsc --noEmit
bun run lint      # biome check .
bun run build     # next build
bun run smoke     # live Agent37 check; needs AGENT37_API_KEY and RUNBOX_TEMPLATE, creates and deletes one VM
```

`bun run smoke` creates `runbox-smoke-<timestamp>`, reads its metadata back through the list call, proves docker, checks `unzip`, `zstd`, `jq` and the pre-installed runner at `/opt/actions-runner`, prints timings, and deletes the VM in a `finally` block.

## Layout

| Path                             | Contents                                                 |
| -------------------------------- | -------------------------------------------------------- |
| `src/core/label.ts`              | `parseRunsOn`: labels to a runner spec, pure             |
| `src/core/decide.ts`             | `decideQueued`, `decideReap`, pure                       |
| `src/core/scope.ts`              | `ownedVms`: keep this deployment's VMs by `app_id`, pure |
| `src/core/scan.ts`               | `decideScan`: which repos to poll, pure                  |
| `src/core/repo-limit.ts`         | `parseRepoLimits`: VM caps per repo, pure                |
| `src/agent37/client.ts`          | Agent37 control-plane client                             |
| `src/github/app.ts`              | webhook verify, installation tokens, JIT, runners        |
| `src/github/queue.ts`            | queued-job scan, cached installation repo list           |
| `src/register/manifest.ts`       | App manifest and register env, pure                      |
| `scripts/register-app.ts`        | one-shot GitHub App manifest flow server                 |
| `src/runner/bootstrap.sh`        | the script exec'd in the VM (and `bootstrap.ts` copy)    |
| `image/`                         | Dockerfile, entrypoint and docker shim for the VM image  |
| `src/runner/image.ts`            | the pinned runner image digest (`RUNNER_IMAGE`)          |
| `src/core/template.ts`           | `decideTemplate`, pure                                   |
| `scripts/ensure-template.ts`     | sync the Agent37 template to the pinned image            |
| `src/service/on-workflow-job.ts` | queued / completed orchestration                         |
| `src/service/activity.ts`        | recent-webhook repos that steer the reconcile scan       |
| `src/service/reconcile.ts`       | cron orchestration                                       |
| `app/api/**`                     | webhook and cron routes                                  |
