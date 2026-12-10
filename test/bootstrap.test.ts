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

  test('uses the official runner image path /home/runner', () => {
    expect(BOOTSTRAP_SCRIPT).toContain('PREBUILT_RUNNER="/home/runner"');
  });
});
