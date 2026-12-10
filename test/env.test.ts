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
  test('treats a missing RUNBOX_POOL as no pool, so an older deployment keeps starting', () => {
    expect(loadEnv(base).RUNBOX_POOL).toBe('');
  });

  test('keeps a set RUNBOX_POOL', () => {
    expect(loadEnv({ ...base, RUNBOX_POOL: '2xrunbox' }).RUNBOX_POOL).toBe('2xrunbox');
  });
});
