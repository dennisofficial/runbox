import { describe, expect, test } from 'bun:test';
import {
  buildManifest,
  checkState,
  loadRegisterEnv,
  manifestTargetUrl,
  RUNBOX_PERMISSIONS,
} from '../src/register/manifest';

const baseEnv = {
  PORT: '3000',
  PUBLIC_URL: 'https://runbox.example.com/',
  WEBHOOK_URL: 'https://runbox.example.com/api/github/webhook',
  APP_NAME: 'runbox',
  OUT_FILE: '/tmp/app.json',
};

describe('loadRegisterEnv', () => {
  test('parses every value and trims a trailing slash from PUBLIC_URL', () => {
    expect(loadRegisterEnv(baseEnv)).toEqual({
      port: 3000,
      publicUrl: 'https://runbox.example.com',
      webhookUrl: 'https://runbox.example.com/api/github/webhook',
      appName: 'runbox',
      outFile: '/tmp/app.json',
      githubOrg: null,
    });
  });

  test('keeps GITHUB_ORG when set', () => {
    expect(loadRegisterEnv({ ...baseEnv, GITHUB_ORG: 'acme' }).githubOrg).toBe('acme');
  });

  test('names every missing or invalid value', () => {
    expect(() => loadRegisterEnv({})).toThrow(/PORT, PUBLIC_URL, WEBHOOK_URL, APP_NAME, OUT_FILE/);
  });

  test('rejects a non-url PUBLIC_URL', () => {
    expect(() => loadRegisterEnv({ ...baseEnv, PUBLIC_URL: 'not a url' })).toThrow();
  });
});

describe('buildManifest', () => {
  test('builds the manifest from the env values', () => {
    const manifest = buildManifest({
      appName: 'runbox',
      webhookUrl: 'https://runbox.example.com/api/github/webhook',
      publicUrl: 'https://runbox.example.com',
    });
    expect(manifest).toEqual({
      name: 'runbox',
      url: 'https://github.com/dennisofficial/runbox',
      hook_attributes: {
        url: 'https://runbox.example.com/api/github/webhook',
        active: true,
      },
      redirect_url: 'https://runbox.example.com/callback',
      public: false,
      default_events: ['workflow_job'],
      default_permissions: { administration: 'write', actions: 'read', metadata: 'read' },
    });
  });

  test('builds a redirect_url without a doubled slash', () => {
    const manifest = buildManifest({
      appName: 'runbox',
      webhookUrl: 'https://runbox.example.com/api/github/webhook',
      publicUrl: 'https://runbox.example.com/',
    });
    expect(manifest.redirect_url).toBe('https://runbox.example.com/callback');
  });

  test('describes the permissions src/github/app.ts needs', () => {
    expect(RUNBOX_PERMISSIONS).toEqual({
      administration: 'write',
      actions: 'read',
      metadata: 'read',
    });
  });
});

describe('manifestTargetUrl', () => {
  test('uses the personal settings URL with no org', () => {
    expect(manifestTargetUrl(null)).toBe('https://github.com/settings/apps/new');
  });

  test('uses the organization settings URL with an org', () => {
    expect(manifestTargetUrl('acme')).toBe(
      'https://github.com/organizations/acme/settings/apps/new',
    );
  });
});

describe('checkState', () => {
  test('matches the same non-empty state', () => {
    expect(checkState('abc123', 'abc123')).toBe(true);
  });

  test('rejects a different, empty or missing state', () => {
    expect(checkState('abc123', 'other')).toBe(false);
    expect(checkState('abc123', '')).toBe(false);
    expect(checkState('abc123', null)).toBe(false);
  });
});
