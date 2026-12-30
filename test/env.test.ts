import { describe, expect, test } from 'bun:test';
import { repoMaxVms } from '../src/core/repo-limit';
import { loadEnv } from '../src/env';

const base = {
  AGENT37_API_KEY: 'key',
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY: 'pem',
  GITHUB_WEBHOOK_SECRET: 'secret',
  RUNBOX_TEMPLATE: 'runbox-ubuntu',
  RUNBOX_MAX_VMS: '20',
  RUNBOX_ALLOW_PUBLIC_REPOS: 'false',
  CRON_SECRET: 'cron',
};

describe('loadEnv RUNBOX_POOL', () => {
  test('ignores a set RUNBOX_POOL, so an older deployment keeps starting', () => {
    expect(() => loadEnv({ ...base, RUNBOX_POOL: '2xrunbox' })).not.toThrow();
  });

  test('exposes no RUNBOX_POOL on the parsed env', () => {
    expect('RUNBOX_POOL' in loadEnv({ ...base, RUNBOX_POOL: '2xrunbox' })).toBe(false);
  });
});

describe('loadEnv RUNBOX_REGISTRY_AUTH', () => {
  test('unset means no registry login', () => {
    expect(loadEnv(base).registryAuth).toBeUndefined();
  });

  test('parses the login', () => {
    expect(loadEnv({ ...base, RUNBOX_REGISTRY_AUTH: 'octocat:token' }).registryAuth).toEqual({
      username: 'octocat',
      password: 'token',
    });
  });

  test('rejects a malformed value at startup', () => {
    expect(() => loadEnv({ ...base, RUNBOX_REGISTRY_AUTH: 'token-only' })).toThrow(
      'invalid runbox environment: RUNBOX_REGISTRY_AUTH',
    );
  });
});

describe('loadEnv RUNBOX_REPO_MAX_VMS', () => {
  test('unset means no repo has a limit of its own', () => {
    expect(repoMaxVms(loadEnv(base).repoLimits, 'acme/widgets')).toBe(Number.POSITIVE_INFINITY);
  });

  test('parses the default and the repo entries', () => {
    const { repoLimits } = loadEnv({ ...base, RUNBOX_REPO_MAX_VMS: '4,acme/widgets=8' });
    expect(repoMaxVms(repoLimits, 'acme/widgets')).toBe(8);
    expect(repoMaxVms(repoLimits, 'acme/other')).toBe(4);
  });

  test('rejects a malformed value at startup', () => {
    expect(() => loadEnv({ ...base, RUNBOX_REPO_MAX_VMS: 'acme=lots' })).toThrow(
      'invalid runbox environment: RUNBOX_REPO_MAX_VMS',
    );
  });
});

describe('loadEnv RUNBOX_PERF_MODE / RUNBOX_PERF_SCHEDULE', () => {
  test('a missing mode means off, so every VM is a plain vm', () => {
    expect(loadEnv(base).perfSetting).toEqual({ mode: 'off' });
  });

  test('accepts always and off', () => {
    expect(loadEnv({ ...base, RUNBOX_PERF_MODE: 'always' }).perfSetting).toEqual({
      mode: 'always',
    });
    expect(loadEnv({ ...base, RUNBOX_PERF_MODE: 'off' }).perfSetting).toEqual({ mode: 'off' });
  });

  test('schedule mode parses the window', () => {
    const { perfSetting } = loadEnv({
      ...base,
      RUNBOX_PERF_MODE: 'schedule',
      RUNBOX_PERF_SCHEDULE: 'Mon-Fri 08:00-19:00 America/New_York',
    });
    expect(perfSetting.mode).toBe('schedule');
    if (perfSetting.mode !== 'schedule') throw new Error('expected schedule mode');
    expect(perfSetting.schedule.zone).toBe('America/New_York');
  });

  test('rejects schedule mode without a schedule', () => {
    expect(() => loadEnv({ ...base, RUNBOX_PERF_MODE: 'schedule' })).toThrow(
      'invalid runbox environment: RUNBOX_PERF_SCHEDULE',
    );
  });

  test('rejects an unknown mode', () => {
    expect(() => loadEnv({ ...base, RUNBOX_PERF_MODE: 'sometimes' })).toThrow('RUNBOX_PERF_MODE');
  });

  test('validates a schedule even when the mode ignores it', () => {
    expect(() =>
      loadEnv({ ...base, RUNBOX_PERF_MODE: 'always', RUNBOX_PERF_SCHEDULE: 'nonsense' }),
    ).toThrow('RUNBOX_PERF_SCHEDULE');
  });
});
