import { describe, expect, test } from 'bun:test';
import { createAgent37Client } from '../src/agent37/client';
import { parseRegistryAuth, type RegistryAuth } from '../src/core/registry-auth';

describe('parseRegistryAuth', () => {
  test('unset or blank means no login', () => {
    expect(parseRegistryAuth(undefined)).toBeUndefined();
    expect(parseRegistryAuth('  ')).toBeUndefined();
  });

  test('splits on the first colon', () => {
    expect(parseRegistryAuth('octocat:to:ken')).toEqual({
      username: 'octocat',
      password: 'to:ken',
    });
  });

  test.each(['token-only', ':token', 'octocat:'])('rejects %p without echoing it', (value) => {
    expect(() => parseRegistryAuth(value)).toThrow(/^RUNBOX_REGISTRY_AUTH is not username:token$/);
  });
});

describe('template writes', () => {
  const send = async (registryAuth?: RegistryAuth) => {
    const bodies: unknown[] = [];
    const client = createAgent37Client({
      apiKey: 'test-key',
      template: 'runbox',
      registryAuth,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ name: 'runbox', revision: 1, image_ref: 'ghcr.io/acme/img' });
      }) as unknown as typeof fetch,
    });
    await client.createTemplate({ name: 'runbox', imageRef: 'ghcr.io/acme/img' });
    await client.updateTemplate({ name: 'runbox', imageRef: 'ghcr.io/acme/img' });
    return bodies;
  };

  test('create and update send the registry login of a private image', async () => {
    const registry_auth = { username: 'octocat', password: 'token' };
    expect(await send(registry_auth)).toEqual([
      { name: 'runbox', image_ref: 'ghcr.io/acme/img', registry_auth },
      { image_ref: 'ghcr.io/acme/img', registry_auth },
    ]);
  });

  test('create and update send no login for a public image', async () => {
    expect(await send()).toEqual([
      { name: 'runbox', image_ref: 'ghcr.io/acme/img' },
      { image_ref: 'ghcr.io/acme/img' },
    ]);
  });
});
