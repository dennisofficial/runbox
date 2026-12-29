import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOOTSTRAP_SCRIPT } from '../src/runner/bootstrap';

// The slice of the bootstrap script that links the image's baked tool cache. Run it in bash against
// a fake layout so the test exercises the real shell code, not a copy of it.
function linkFunction(): string {
  const match = BOOTSTRAP_SCRIPT.match(/link_baked_tools\(\) \{[\s\S]*?\n\}\n/);
  if (!match) throw new Error('link_baked_tools is missing from BOOTSTRAP_SCRIPT');
  return match[0];
}

function runLink(baked: string, disk: string) {
  const script = `set -euo pipefail\n${linkFunction()}DISK="${disk}"\nlink_baked_tools\n`;
  const result = Bun.spawnSync(['bash', '-c', script], {
    env: { ...process.env, RUNBOX_BAKED_TOOLCACHE: baked },
  });
  return result;
}

// Builds an /opt/hostedtoolcache-like root: <baked>/node/<version>/x64/ plus its x64.complete marker.
function makeBaked(baked: string, versions: string[]) {
  for (const version of versions) {
    const bin = join(baked, 'node', version, 'x64', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'node'), '#!/bin/sh\necho baked\n');
    writeFileSync(join(baked, 'node', version, 'x64.complete'), '');
  }
}

function runAllowSudo(sudoExitCode: number): string {
  const match = BOOTSTRAP_SCRIPT.match(/allow_root_sudo\(\) \{[\s\S]*?\n\}\n/);
  if (!match) throw new Error('allow_root_sudo is missing from BOOTSTRAP_SCRIPT');
  const dir = mkdtempSync(join(tmpdir(), 'runbox-sudo-'));
  const sudoers = join(dir, 'sudoers');
  writeFileSync(sudoers, '%sudo ALL=(ALL:ALL) NOPASSWD:ALL\n');
  writeFileSync(join(dir, 'sudo'), `#!/bin/sh\nexit ${sudoExitCode}\n`, { mode: 0o755 });
  const result = Bun.spawnSync(['bash', '-c', `set -Eeuo pipefail\n${match[0]}allow_root_sudo\n`], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNBOX_SUDOERS: sudoers },
  });
  expect(result.exitCode).toBe(0);
  return readFileSync(sudoers, 'utf8');
}

describe('bootstrap script', () => {
  test('lets root use sudo when the image refuses it, and changes nothing otherwise', () => {
    expect(runAllowSudo(1)).toBe(
      '%sudo ALL=(ALL:ALL) NOPASSWD:ALL\nroot ALL=(ALL:ALL) NOPASSWD:ALL\n',
    );
    expect(runAllowSudo(0)).toBe('%sudo ALL=(ALL:ALL) NOPASSWD:ALL\n');
  });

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

  test('links baked tools into the disk tool cache without copying, idempotently', () => {
    const root = mkdtempSync(join(tmpdir(), 'runbox-link-'));
    const baked = join(root, 'opt', 'hostedtoolcache');
    const versions = ['22.20.0', '24.11.0'];
    makeBaked(baked, versions);
    const disk = join(root, 'disk');

    expect(runLink(baked, disk).exitCode).toBe(0);
    expect(runLink(baked, disk).exitCode).toBe(0); // a second run must not break the links

    for (const version of versions) {
      const link = join(disk, 'hostedtoolcache', 'node', version, 'x64');
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(join(baked, 'node', version, 'x64')));
      const marker = join(disk, 'hostedtoolcache', 'node', version, 'x64.complete');
      expect(existsSync(marker)).toBe(true);
      expect(lstatSync(marker).isSymbolicLink()).toBe(false);
    }
  });

  test('is a no-op when the baked tool cache is absent (an older image)', () => {
    const root = mkdtempSync(join(tmpdir(), 'runbox-link-empty-'));
    const disk = join(root, 'disk');

    expect(runLink(join(root, 'no-such-opt'), disk).exitCode).toBe(0);
    expect(existsSync(join(disk, 'hostedtoolcache', 'node'))).toBe(false);
  });
});
