/**
 * The bootstrap script as a string, so the controller can ship it to the VM without a file read.
 * `bootstrap.test.ts` fails when this copy drifts from bootstrap.sh.
 */
export const BOOTSTRAP_SCRIPT = `#!/usr/bin/env bash
# Runs inside the Agent37 VM. Starts exactly one JIT GitHub Actions runner, detached.
# The runbox image ships the runner at /home/runner; the download below is the fallback for a VM
# built from a stock template. The JIT config arrives in RUNBOX_JIT (set as VM env at create) and
# is never echoed.
set -Eeuo pipefail

RUNNER_VERSION="2.338.2"
RUNNER_SHA256="baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40"
PREBUILT_RUNNER="/home/runner"
RUNNER_HOME="/opt/runbox-runner"
LOG="/var/log/runbox-runner.log"
HOOK_DIR="/opt/runbox-hooks"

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

# Writes the two GitHub Actions job hooks and the sampler they share. The runner exposes them to
# the job through ACTIONS_RUNNER_HOOK_JOB_STARTED and ACTIONS_RUNNER_HOOK_JOB_COMPLETED; the
# completed hook prints one RUNBOX_USAGE line so a job's real size shows in its log.
setup_usage_hooks() {
  mkdir -p "$HOOK_DIR"

  cat > "$HOOK_DIR/usage-sampler.sh" <<'RUNBOX_SAMPLER'
#!/usr/bin/env bash
# Background sampler for one job. Appends "cpu_busy_pct mem_used_mb disk_used_gb steal_pct"
# every interval until the stop file appears. Pure shell and awk, no extra packages.
set -u
dir="\${RUNBOX_USAGE_DIR:-/tmp/runbox-usage}"
data="\${HOME:-/root}/docker"
interval="\${RUNBOX_USAGE_INTERVAL:-5}"

cpu_counters() {
  awk '/^cpu /{ idle=$5; steal=$9+0; total=0; for (i=2;i<=NF;i++) total+=$i; print idle, total, steal; exit }' /proc/stat 2>/dev/null
}
mem_total_kb() {
  awk '/^MemTotal:/{ print $2; exit }' /proc/meminfo 2>/dev/null
}
mem_avail_kb() {
  awk '/^MemAvailable:/{ print $2; exit }' /proc/meminfo 2>/dev/null
}
disk_used_gb() {
  df -Pk "$1" 2>/dev/null | awk 'NR==2{ printf "%d", $3/1048576 }'
}

total_kb="$(mem_total_kb)"
read -r prev_idle prev_total prev_steal < <(cpu_counters)
[ -n "\${prev_total:-}" ] || prev_total=0
[ -n "\${prev_idle:-}" ] || prev_idle=0
[ -n "\${prev_steal:-}" ] || prev_steal=0

while :; do
  sleep "$interval" || break
  [ -f "$dir/stop" ] && break
  read -r cur_idle cur_total cur_steal < <(cpu_counters)
  [ -n "\${cur_total:-}" ] || continue
  dt=$((cur_total - prev_total))
  di=$((cur_idle - prev_idle))
  ds=$(( \${cur_steal:-0} - \${prev_steal:-0} ))
  [ "$ds" -lt 0 ] && ds=0
  cpu=0
  steal=0
  [ "$dt" -gt 0 ] && cpu=$(( 100 * (dt - di) / dt )) && steal=$(( 100 * ds / dt ))
  avail="$(mem_avail_kb)"
  mem=0
  [ -n "$avail" ] && [ -n "$total_kb" ] && mem=$(( (total_kb - avail) / 1024 ))
  root_gb="$(disk_used_gb /)"
  data_gb="$(disk_used_gb "$data")"
  disk=$(( \${root_gb:-0} > \${data_gb:-0} ? \${root_gb:-0} : \${data_gb:-0} ))
  echo "$cpu $mem $disk $steal" >> "$dir/samples"
  prev_idle="$cur_idle"
  prev_total="$cur_total"
  prev_steal="\${cur_steal:-0}"
done
RUNBOX_SAMPLER

  cat > "$HOOK_DIR/usage-started.sh" <<'RUNBOX_STARTED'
#!/usr/bin/env bash
# GitHub Actions job-start hook. Records VM totals, clears the previous job's samples and starts
# the detached sampler. It must never fail the job, so every step is best-effort and it exits 0.
set +e
{
  hook_dir="$(cd "$(dirname "$0")" && pwd)"
  dir="\${RUNBOX_USAGE_DIR:-/tmp/runbox-usage}"
  mkdir -p "$dir"
  rm -f "$dir/stop"
  : > "$dir/samples"
  date +%s > "$dir/start_epoch"
  nproc > "$dir/nproc" 2>/dev/null
  awk '/^MemTotal:/{ print $2; exit }' /proc/meminfo > "$dir/mem_total_kb" 2>/dev/null
  df -Pk "\${HOME:-/root}" 2>/dev/null | awk 'NR==2{ printf "%d", $2/1048576 }' > "$dir/disk_total_gb"
  data="\${HOME:-/root}/docker"
  if [ -d "$data" ]; then
    df -Pk "$data" 2>/dev/null | awk 'NR==2{ printf "%d", $2/1048576 }' > "$dir/data_total_gb"
  fi
  setsid bash "$hook_dir/usage-sampler.sh" >/dev/null 2>&1 < /dev/null &
} 2>/dev/null
exit 0
RUNBOX_STARTED

  cat > "$HOOK_DIR/usage-completed.sh" <<'RUNBOX_COMPLETED'
#!/usr/bin/env bash
# GitHub Actions job-completed hook. Stops the sampler and prints exactly one RUNBOX_USAGE line as
# JSON after the prefix. It must never fail the job, so every step is best-effort and it exits 0.
set +e
{
  dir="\${RUNBOX_USAGE_DIR:-/tmp/runbox-usage}"
  now="$(date +%s)"
  : > "$dir/stop"
  start="$(cat "$dir/start_epoch" 2>/dev/null)"
  [ -n "$start" ] || start="$now"
  seconds=$(( now - start ))
  [ "$seconds" -ge 0 ] || seconds=0
  cpus="$(cat "$dir/nproc" 2>/dev/null)"
  [ -n "$cpus" ] || cpus=1
  mem_kb="$(cat "$dir/mem_total_kb" 2>/dev/null)"
  [ -n "$mem_kb" ] || mem_kb=0
  mem_total_mb=$(( mem_kb / 1024 ))
  disk_total="$(cat "$dir/disk_total_gb" 2>/dev/null)"
  [ -n "$disk_total" ] || disk_total=0
  vm_type="\${RUNBOX_VM_TYPE:-vm}"
  [ "$vm_type" = "performance" ] || vm_type=vm
  samples="$dir/samples"
  [ -f "$samples" ] || : > "$samples"
  stats="$(awk '
    function p95(a, n,   i, j, t, v) {
      if (n <= 0) return 0
      for (i = 2; i <= n; i++) { t = a[i]; for (j = i - 1; j > 0 && a[j] > t; j--) a[j + 1] = a[j]; a[j + 1] = t }
      v = int(0.95 * n); if (v < 1) v = 1; if (v > n) v = n
      return int(a[v])
    }
    { n++; cpu[n] = $1 + 0; mem[n] = $2 + 0; dsk[n] = $3 + 0; st[n] = $4 + 0; sum += $1 + 0; sum_st += $4 + 0;
      if ($1 + 0 > cmax) cmax = $1 + 0
      if ($2 + 0 > mmax) mmax = $2 + 0
      if ($3 + 0 > dmax) dmax = $3 + 0
      if ($4 + 0 > stmax) stmax = $4 + 0 }
    END { cavg = (n > 0) ? int(sum / n) : 0; stavg = (n > 0) ? int(sum_st / n) : 0; print n, cavg, p95(cpu, n), int(cmax), int(mmax), p95(mem, n), int(dmax), stavg, p95(st, n), int(stmax) }
  ' "$samples" 2>/dev/null)"
  set -- $stats
  count="\${1:-0}"; cavg="\${2:-0}"; cp95="\${3:-0}"; cmax="\${4:-0}"
  mmax="\${5:-0}"; mp95="\${6:-0}"; dmax="\${7:-0}"
  stavg="\${8:-0}"; stp95="\${9:-0}"; stmax="\${10:-0}"
  echo 'RUNBOX_USAGE {"v":3,"cpus":'"$cpus"',"mem_total_mb":'"$mem_total_mb"',"disk_total_gb":'"$disk_total"',"seconds":'"$seconds"',"samples":'"$count"',"cpu_avg_pct":'"$cavg"',"cpu_p95_pct":'"$cp95"',"cpu_max_pct":'"$cmax"',"mem_peak_mb":'"$mmax"',"mem_p95_mb":'"$mp95"',"disk_peak_gb":'"$dmax"',"steal_avg_pct":'"$stavg"',"steal_p95_pct":'"$stp95"',"steal_max_pct":'"$stmax"',"vm_type":"'"$vm_type"'"}'
} 2>/dev/null
exit 0
RUNBOX_COMPLETED

  chmod 700 "$HOOK_DIR"/usage-*.sh 2>/dev/null || true
}

# Links the image's baked tool cache into the disk tool cache without copying. The image bakes
# tools under /opt/hostedtoolcache (Node 22/24); setup actions look in RUNNER_TOOL_CACHE, so each
# baked <tool>/<version>/<arch> marked by <arch>.complete gets a symlink there and a copied
# .complete marker. A few symlinks, so it is safe to run before the runner starts, and a no-op
# when the image has no baked cache (an older image).
link_baked_tools() {
  local baked="\${RUNBOX_BAKED_TOOLCACHE:-/opt/hostedtoolcache}"
  local marker tool version arch target
  [ -d "$baked" ] || return 0
  for marker in "$baked"/*/*/*.complete; do
    [ -e "$marker" ] || continue
    tool="$(basename "$(dirname "$(dirname "$marker")")")"
    version="$(basename "$(dirname "$marker")")"
    arch="$(basename "$marker" .complete)"
    target="$baked/$tool/$version/$arch"
    [ -d "$target" ] || continue
    mkdir -p "$DISK/hostedtoolcache/$tool/$version"
    ln -sfn "$target" "$DISK/hostedtoolcache/$tool/$version/$arch"
    touch "$DISK/hostedtoolcache/$tool/$version/$arch.complete"
  done
}

# The runner runs as root, and the base image writes an /etc/sudoers that names only the sudo group,
# so \`sudo\` in a job fails with "root is not in the sudoers file". GitHub's own machines allow it.
allow_root_sudo() {
  command -v sudo >/dev/null 2>&1 || return 0
  sudo -n true >/dev/null 2>&1 && return 0
  echo 'root ALL=(ALL:ALL) NOPASSWD:ALL' >> "\${RUNBOX_SUDOERS:-/etc/sudoers}"
}

# Start the runner first. The image entrypoint starts dockerd at boot and the docker shim blocks
# until the daemon answers, so docker readiness never holds the runner back. A job that needs
# docker calls it and waits there instead.
choose_runner
setup_usage_hooks
allow_root_sudo

if [ "\${RUNBOX_PREPARE_ONLY:-}" = "1" ]; then
  echo "RUNBOX_PREPARE_OK"
  exit 0
fi

if [ -z "\${RUNBOX_JIT:-}" ]; then
  echo "runbox: RUNBOX_JIT is empty" >&2
  exit 64
fi

# Agent37 mounts the VM disk at $HOME (/root); / is a small overlay. The job checkout, temp files
# and tool downloads must live on the disk, or a large install fills / and fails with ENOSPC.
DISK="\${HOME:-/root}"
mkdir -p "$DISK/_work" "$DISK/hostedtoolcache" "$DISK/tmp"
link_baked_tools
chmod 1777 "$DISK/tmp"
# A bind mount, not a symlink: git resolves a symlink to the real path, so the checkout action's
# includeIf rule for $RUNNER_HOME/_work stops matching and the clone loses its credentials.
mkdir -p "$RUNNER_HOME/_work"
if ! mountpoint -q "$RUNNER_HOME/_work"; then
  mount --bind "$DISK/_work" "$RUNNER_HOME/_work"
fi
export RUNNER_TOOL_CACHE="$DISK/hostedtoolcache"
export AGENT_TOOLSDIRECTORY="$DISK/hostedtoolcache"
export TMPDIR="$DISK/tmp"

cd "$RUNNER_HOME"
umask 077
printf '%s' "$RUNBOX_JIT" > "$RUNNER_HOME/.jitconfig"
export RUNNER_ALLOW_RUNASROOT=1
export RUNNER_TRACKING_ID=""
export ACTIONS_RUNNER_HOOK_JOB_STARTED="$HOOK_DIR/usage-started.sh"
export ACTIONS_RUNNER_HOOK_JOB_COMPLETED="$HOOK_DIR/usage-completed.sh"

setsid nohup ./run.sh --jitconfig "$(cat "$RUNNER_HOME/.jitconfig")" >>"$LOG" 2>&1 &
# The runner has the JIT config in its arguments already; shred the on-disk copy once it is up. That
# wait runs detached in the background, so it stays off the path that starts the runner.
setsid sh -c 'sleep 5; shred -u "$0" 2>/dev/null || rm -f "$0"' "$RUNNER_HOME/.jitconfig" \\
  >/dev/null 2>&1 &
echo "RUNBOX_RUNNER_STARTED log=\${LOG}"
`;
