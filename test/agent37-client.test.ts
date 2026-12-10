import { describe, expect, test } from 'bun:test';
import { Agent37Error, createAgent37Client, parseErrorCode } from '../src/agent37/client';
import { DEFAULT_SPEC } from '../src/core/label';

const createInput = {
  name: 'runbox-42',
  spec: DEFAULT_SPEC,
  type: 'vm' as const,
  env: {},
  metadata: { runbox: '1' },
  idempotencyKey: 'runbox-42',
};

const client = (fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) =>
  createAgent37Client({
    apiKey: 'test-key',
    template: 'runbox',
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleep: async () => {},
  });

const errorFrom = async (promise: Promise<unknown>): Promise<Agent37Error> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Agent37Error) return error;
    throw error;
  }
  throw new Error('expected an Agent37Error');
};

describe('parseErrorCode', () => {
  test('reads a top-level code', () => {
    expect(parseErrorCode('{"code":"instance_limit_reached"}')).toBe('instance_limit_reached');
  });

  test('reads a nested error.code', () => {
    expect(parseErrorCode('{"error":{"code":"no_capacity"}}')).toBe('no_capacity');
  });

  test('reads a string error', () => {
    expect(parseErrorCode('{"error":"no_capacity"}')).toBe('no_capacity');
  });

  test('returns null for a non-JSON body', () => {
    expect(parseErrorCode('502 Bad Gateway')).toBeNull();
  });
});

describe('createVm error codes', () => {
  test('exposes the typed code for a quota error', async () => {
    const failing = client(
      async () => new Response('{"code":"instance_limit_reached"}', { status: 409 }),
    );
    const error = await errorFrom(failing.createVm(createInput));
    expect(error.code).toBe('instance_limit_reached');
    expect(error.status).toBe(409);
  });

  test('does not retry a 503 no_capacity create', async () => {
    let calls = 0;
    const failing = client(async () => {
      calls += 1;
      return new Response('{"code":"no_capacity"}', { status: 503 });
    });
    const error = await errorFrom(failing.createVm(createInput));
    expect(error.code).toBe('no_capacity');
    expect(calls).toBe(1);
  });

  test('returns the created VM on success', async () => {
    const ok = client(
      async () =>
        new Response(
          JSON.stringify({ id: 'vm-1', name: 'runbox-42', status: 'running', created: 1 }),
          { status: 200 },
        ),
    );
    const vm = await ok.createVm(createInput);
    expect(vm.id).toBe('vm-1');
    expect(vm.name).toBe('runbox-42');
  });

  test('sends the requested instance type in the create body', async () => {
    let body: { type?: string } = {};
    const ok = client(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: 'vm-1', name: 'runbox-42', status: 'running' }), {
        status: 200,
      });
    });
    await ok.createVm({ ...createInput, type: 'performance' });
    expect(body.type).toBe('performance');
  });
});

describe('pool lifecycle calls', () => {
  test('startVm posts to the start endpoint and accepts 202', async () => {
    let seen = '';
    const ok = client(async (url, init) => {
      seen = `${init?.method} ${url}`;
      return new Response('', { status: 202 });
    });
    await ok.startVm('vm-1');
    expect(seen).toContain('POST');
    expect(seen).toContain('/instances/vm-1/start');
  });

  test('stopVm posts to the stop endpoint and treats 404 as success', async () => {
    let seen = '';
    const ok = client(async (url, init) => {
      seen = `${init?.method} ${url}`;
      return new Response('', { status: 404 });
    });
    await ok.stopVm('vm-1');
    expect(seen).toContain('/instances/vm-1/stop');
  });

  test('updateMetadata patches the instance with a metadata body', async () => {
    let body: unknown;
    const ok = client(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response('', { status: 200 });
    });
    await ok.updateMetadata('vm-1', { state: 'claimed' });
    expect(body).toEqual({ metadata: { state: 'claimed' } });
  });

  test('exec sends the deadline in seconds so a hung probe cannot outlive it', async () => {
    let body: { command?: string; timeout?: number } = {};
    const ok = client(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response('{"exit_code":0,"stdout":""}', { status: 200 });
    });
    await ok.exec('vm-1', 'true', { timeoutMs: 10_000 });
    expect(body.timeout).toBe(10);
    expect(body.command).toBe('true');
  });

  test('exec omits the timeout when none is given', async () => {
    let body: { command?: string; timeout?: number } = {};
    const ok = client(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response('{"exit_code":0,"stdout":""}', { status: 200 });
    });
    await ok.exec('vm-1', 'true');
    expect(body.timeout).toBeUndefined();
  });
});
