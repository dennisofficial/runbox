import { z } from 'zod';
import type { RunnerSpec } from '../core/label';

/** Typed Agent37 control-plane client. One client per installation (one API key each). */

export type Agent37Vm = {
  id: string;
  name: string;
  status: string;
  createdAt: number;
};

export type Agent37Port = {
  createVm(input: {
    name: string;
    spec: RunnerSpec;
    env: Record<string, string>;
    idempotencyKey: string;
  }): Promise<Agent37Vm>;
  exec(id: string, command: string): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  deleteVm(id: string): Promise<void>;
  listVms(input: { prefix: string }): Promise<Agent37Vm[]>;
};

/**
 * The API accepts only these shape families (probed 2026-12-09). A requested spec maps to the
 * smallest shape that satisfies it, so the pure default of 2 vCPU / 8 GB lands on 4/8.
 */
const SHAPES = [
  { cpu: 2, memory: 4, maxDisk: 60 },
  { cpu: 4, memory: 8, maxDisk: 100 },
  { cpu: 4, memory: 16, maxDisk: 100 },
  { cpu: 4, memory: 32, maxDisk: 100 },
  { cpu: 8, memory: 64, maxDisk: 100 },
] as const;

export function toResources(spec: RunnerSpec): { cpu: number; memory: number; disk: number } {
  const shape = SHAPES.find((s) => s.cpu >= spec.cpu && s.memory >= spec.mem);
  if (shape === undefined) {
    throw new Error(`no Agent37 shape for ${spec.cpu} vCPU / ${spec.mem} GB`);
  }
  return { cpu: shape.cpu, memory: shape.memory, disk: Math.min(spec.disk, shape.maxDisk) };
}

const instanceSchema = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  status: z.string(),
  created: z.number().optional(),
});

const listSchema = z.object({ data: z.array(instanceSchema) });

const execSchema = z.object({
  exit_code: z.number(),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
});

const toVm = (input: z.infer<typeof instanceSchema>, fallbackName: string): Agent37Vm => ({
  id: input.id,
  name: input.name ?? fallbackName,
  status: input.status,
  createdAt: (input.created ?? Math.floor(Date.now() / 1000)) * 1000,
});

const RETRYABLE = (status: number) => status === 429 || status >= 500;

export type Agent37ClientOptions = {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
};

export function createAgent37Client(options: Agent37ClientOptions): Agent37Port {
  const baseUrl = options.baseUrl ?? 'https://api.agent37.com/v1';
  const doFetch = options.fetchImpl ?? fetch;
  const maxAttempts = options.maxAttempts ?? 4;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const request = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await doFetch(`${baseUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!RETRYABLE(response.status) || attempt === maxAttempts) return response;
        lastError = new Error(`agent37 ${method} ${path} -> ${response.status}`);
      } catch (error) {
        lastError = error;
        if (attempt === maxAttempts) throw error;
      }
      await sleep(500 * 2 ** (attempt - 1));
    }
    throw lastError instanceof Error ? lastError : new Error('agent37 request failed');
  };

  return {
    async createVm({ name, spec, env, idempotencyKey }) {
      const response = await request(
        'POST',
        '/instances',
        {
          template: 'agent37-ubuntu',
          type: 'vm',
          region: 'us',
          resources: toResources(spec),
          name,
          env,
          auto_sleep: false,
          network: 'allow-all',
        },
        { 'idempotency-key': idempotencyKey },
      );
      if (!response.ok) {
        throw new Error(`agent37 create ${name} -> ${response.status} ${await response.text()}`);
      }
      return toVm(instanceSchema.parse(await response.json()), name);
    },

    async exec(id, command) {
      const response = await request('POST', `/instances/${id}/exec`, { command });
      if (!response.ok) {
        throw new Error(`agent37 exec ${id} -> ${response.status} ${await response.text()}`);
      }
      const parsed = execSchema.parse(await response.json());
      return { exitCode: parsed.exit_code, stdout: parsed.stdout, stderr: parsed.stderr };
    },

    async deleteVm(id) {
      const response = await request('DELETE', `/instances/${id}`);
      if (!response.ok && response.status !== 404) {
        throw new Error(`agent37 delete ${id} -> ${response.status} ${await response.text()}`);
      }
    },

    async listVms({ prefix }) {
      const response = await request('GET', '/instances?limit=200');
      if (!response.ok) {
        throw new Error(`agent37 list -> ${response.status} ${await response.text()}`);
      }
      const parsed = listSchema.parse(await response.json());
      return parsed.data
        .filter((instance) => instance.name?.startsWith(prefix) ?? false)
        .map((instance) => toVm(instance, ''));
    },
  };
}
