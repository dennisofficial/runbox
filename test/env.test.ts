import { describe, expect, test } from 'bun:test';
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

describe('loadEnv RUNBOX_PERF_SHARE', () => {
  test('treats a missing share as 0, so every VM stays a vm', () => {
    expect(loadEnv(base).RUNBOX_PERF_SHARE).toBe(0);
  });

  test('accepts a probability inside 0..1', () => {
    expect(loadEnv({ ...base, RUNBOX_PERF_SHARE: '0.5' }).RUNBOX_PERF_SHARE).toBe(0.5);
    expect(loadEnv({ ...base, RUNBOX_PERF_SHARE: '1' }).RUNBOX_PERF_SHARE).toBe(1);
  });

  test('rejects a value above 1', () => {
    expect(() => loadEnv({ ...base, RUNBOX_PERF_SHARE: '1.5' })).toThrow(
      'invalid runbox environment: RUNBOX_PERF_SHARE',
    );
  });

  test('rejects a value below 0 and a non-number', () => {
    expect(() => loadEnv({ ...base, RUNBOX_PERF_SHARE: '-0.1' })).toThrow('RUNBOX_PERF_SHARE');
    expect(() => loadEnv({ ...base, RUNBOX_PERF_SHARE: 'half' })).toThrow('RUNBOX_PERF_SHARE');
  });
});
