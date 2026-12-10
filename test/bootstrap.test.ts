import { describe, expect, test } from 'bun:test';
import { BOOTSTRAP_SCRIPT } from '../src/runner/bootstrap';

describe('bootstrap script', () => {
  test('matches src/runner/bootstrap.sh byte for byte', async () => {
    const file = await Bun.file(new URL('../src/runner/bootstrap.sh', import.meta.url)).text();
    expect(BOOTSTRAP_SCRIPT).toBe(file);
  });

  test('never echoes the JIT config and is prep-safe', () => {
    expect(BOOTSTRAP_SCRIPT).toContain('RUNBOX_JIT');
    expect(BOOTSTRAP_SCRIPT).not.toContain('echo "$RUNBOX_JIT"');
    expect(BOOTSTRAP_SCRIPT).toContain('RUNBOX_PREPARE_ONLY');
    expect(BOOTSTRAP_SCRIPT).toContain('sha256sum -c -');
    expect(BOOTSTRAP_SCRIPT).toContain('2.338.2');
  });

  test('starts the runner without blocking on docker readiness', () => {
    expect(BOOTSTRAP_SCRIPT).not.toContain('wait_for_docker');
    expect(BOOTSTRAP_SCRIPT).toContain('./run.sh --jitconfig');
  });

  test('shreds the JIT config in the background after the runner starts', () => {
    const runIndex = BOOTSTRAP_SCRIPT.indexOf('./run.sh --jitconfig');
    const shredIndex = BOOTSTRAP_SCRIPT.indexOf('shred -u');
    expect(runIndex).toBeGreaterThan(-1);
    expect(shredIndex).toBeGreaterThan(runIndex);
    // The wait and shred run detached, so the exec that starts the runner returns at once.
    expect(BOOTSTRAP_SCRIPT).toContain("setsid sh -c 'sleep 5; shred");
  });

  test('uses the official runner image path /home/runner', () => {
    expect(BOOTSTRAP_SCRIPT).toContain('PREBUILT_RUNNER="/home/runner"');
  });

  test('puts the job work folder, temp and tool cache on the VM disk, not the small overlay', () => {
    expect(BOOTSTRAP_SCRIPT).toContain('mount --bind "$DISK/_work" "$RUNNER_HOME/_work"');
    expect(BOOTSTRAP_SCRIPT).not.toContain('ln -s "$DISK/_work"');
    expect(BOOTSTRAP_SCRIPT).toContain('export TMPDIR="$DISK/tmp"');
    expect(BOOTSTRAP_SCRIPT).toContain('export RUNNER_TOOL_CACHE="$DISK/hostedtoolcache"');
  });

  test('writes and exports the job usage hooks for the runner', () => {
    expect(BOOTSTRAP_SCRIPT).toContain(
      'ACTIONS_RUNNER_HOOK_JOB_STARTED="$HOOK_DIR/usage-started.sh"',
    );
    expect(BOOTSTRAP_SCRIPT).toContain(
      'ACTIONS_RUNNER_HOOK_JOB_COMPLETED="$HOOK_DIR/usage-completed.sh"',
    );
    expect(BOOTSTRAP_SCRIPT).toContain('usage-sampler.sh');
  });

  test('the completed hook prints one JSON usage line after the prefix', () => {
    for (const field of [
      '"v":3',
      '"vm_type":"',
      '"cpus":',
      '"mem_total_mb":',
      '"disk_total_gb":',
      '"seconds":',
      '"samples":',
      '"cpu_avg_pct":',
      '"cpu_p95_pct":',
      '"cpu_max_pct":',
      '"mem_peak_mb":',
      '"mem_p95_mb":',
      '"disk_peak_gb":',
      '"steal_avg_pct":',
      '"steal_p95_pct":',
      '"steal_max_pct":',
    ]) {
      expect(BOOTSTRAP_SCRIPT).toContain(field);
    }
  });
});
