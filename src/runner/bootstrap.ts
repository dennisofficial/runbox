/**
 * The bootstrap script as a string, so the controller can ship it to the VM without a file read.
 * `bootstrap.test.ts` fails when this copy drifts from bootstrap.sh.
 */
export const BOOTSTRAP_SCRIPT = `#!/usr/bin/env bash
# Runs inside the Agent37 VM. Starts exactly one JIT GitHub Actions runner, detached.
# The runbox image ships the runner at /opt/actions-runner; the download below is the fallback
# for a VM built from a stock template. The JIT config arrives in RUNBOX_JIT (set as VM env at
# create) and is never echoed.
set -Eeuo pipefail

RUNNER_VERSION="2.338.2"
RUNNER_SHA256="baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40"
PREBUILT_RUNNER="/opt/actions-runner"
RUNNER_HOME="/opt/runbox-runner"
LOG="/var/log/runbox-runner.log"

wait_for_docker() {
  for _ in $(seq 1 90); do
    if [ -S /var/run/docker.sock ] && docker info >/dev/null 2>&1; then
      docker info --format 'docker {{.ServerVersion}}'
      return 0
    fi
    sleep 1
  done
  echo "runbox: dockerd did not become ready" >&2
  return 1
}

choose_runner() {
  if [ -x "$PREBUILT_RUNNER/run.sh" ] && [ -x "$PREBUILT_RUNNER/config.sh" ]; then
    RUNNER_HOME="$PREBUILT_RUNNER"
    echo "runbox: using pre-installed runner at $RUNNER_HOME"
    return 0
  fi
  mkdir -p "$RUNNER_HOME"
  cd "$RUNNER_HOME"
  if [ -x "$RUNNER_HOME/run.sh" ] && [ -x "$RUNNER_HOME/config.sh" ]; then
    return 0
  fi
  curl -fsSL --retry 3 -o runner.tar.gz \\
    "https://github.com/actions/runner/releases/download/v\${RUNNER_VERSION}/actions-runner-linux-x64-\${RUNNER_VERSION}.tar.gz"
  echo "\${RUNNER_SHA256}  runner.tar.gz" | sha256sum -c -
  tar xzf runner.tar.gz
  rm -f runner.tar.gz
  ./bin/installdependencies.sh >/dev/null 2>&1 || true
}

wait_for_docker
choose_runner

if [ "\${RUNBOX_PREPARE_ONLY:-}" = "1" ]; then
  echo "RUNBOX_PREPARE_OK"
  exit 0
fi

if [ -z "\${RUNBOX_JIT:-}" ]; then
  echo "runbox: RUNBOX_JIT is empty" >&2
  exit 64
fi

cd "$RUNNER_HOME"
umask 077
printf '%s' "$RUNBOX_JIT" > "$RUNNER_HOME/.jitconfig"
export RUNNER_ALLOW_RUNASROOT=1
export RUNNER_TRACKING_ID=""

setsid nohup ./run.sh --jitconfig "$(cat "$RUNNER_HOME/.jitconfig")" >>"$LOG" 2>&1 &
sleep 5
shred -u "$RUNNER_HOME/.jitconfig" 2>/dev/null || rm -f "$RUNNER_HOME/.jitconfig"
echo "RUNBOX_RUNNER_STARTED log=\${LOG}"
`;
