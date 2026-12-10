import { z } from 'zod';
import type { RunnerSpec } from '../core/label';

/** Typed Agent37 control-plane client. One client per deployment (one API key from env). */

export type Agent37Vm = {
  id: string;
  name: string;
  status: string;
  createdAt: number;
  metadata?: Record<string, string>;
};

export type Agent37Template = {
  name: string;
  revision: number | null;
  imageRef: string | null;
};

export type Agent37Port = {
  createVm(input: {
    name: string;
    spec: RunnerSpec;
    env: Record<string, string>;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }): Promise<Agent37Vm>;
  exec(id: string, command: string): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  deleteVm(id: string): Promise<void>;
  listVms(input: { prefix: string }): Promise<Agent37Vm[]>;
  /** The template, or null when the account has none with that name. */
  getTemplate(name: string): Promise<Agent37Template | null>;
  createTemplate(input: { name: string; imageRef: string }): Promise<Agent37Template>;
  updateTemplate(input: { name: string; imageRef: string }): Promise<Agent37Template>;
};

export class Agent37Error extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'Agent37Error';
  }
}

/**
 * The API accepts only these shape families (probed 2026-12-09). A requested spec maps to the
 * smallest shape that satisfies it.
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
  metadata: z.record(z.string(), z.string()).nullish(),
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
  metadata: input.metadata ?? undefined,
});

const RETRYABLE = (status: number) => status === 429 || status >= 500;

const templateSchema = z.object({
  name: z.string(),
  revision: z.number().nullish(),
  image_ref: z.string().nullish(),
});

const toTemplate = (input: z.infer<typeof templateSchema>): Agent37Template => ({
  name: input.name,
  revision: input.revision ?? null,
  imageRef: input.image_ref ?? null,
});

export type Agent37ClientOptions = {
  apiKey: string;
  /** Agent37 template every VM boots from (the runbox runner image). */
  template: string;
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
    async createVm({ name, spec, env, metadata, idempotencyKey }) {
      const response = await request(
        'POST',
        '/instances',
        {
          template: options.template,
          type: 'vm',
          region: 'us',
          resources: toResources(spec),
          name,
          metadata,
          env,
          auto_sleep: false,
          network: 'allow-all',
        },
        { 'idempotency-key': idempotencyKey },
      );
      if (!response.ok) {
        throw new Agent37Error(
          `agent37 create ${name} -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
      return toVm(instanceSchema.parse(await response.json()), name);
    },

    async exec(id, command) {
      const response = await request('POST', `/instances/${id}/exec`, { command });
      if (!response.ok) {
        throw new Agent37Error(
          `agent37 exec ${id} -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
      const parsed = execSchema.parse(await response.json());
      return { exitCode: parsed.exit_code, stdout: parsed.stdout, stderr: parsed.stderr };
    },

    async deleteVm(id) {
      const response = await request('DELETE', `/instances/${id}`);
      if (!response.ok && response.status !== 404) {
        throw new Agent37Error(
          `agent37 delete ${id} -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
    },

    async listVms({ prefix }) {
      const response = await request('GET', '/instances?limit=200');
      if (!response.ok) {
        throw new Agent37Error(
          `agent37 list -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
      const parsed = listSchema.parse(await response.json());
      return parsed.data
        .filter((instance) => instance.name?.startsWith(prefix) ?? false)
        .map((instance) => toVm(instance, ''));
    },

    async getTemplate(name) {
      const response = await request('GET', `/templates/${encodeURIComponent(name)}`);
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Agent37Error(
          `agent37 template ${name} -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
      return toTemplate(templateSchema.parse(await response.json()));
    },

    async createTemplate({ name, imageRef }) {
      const response = await request('POST', '/templates', { name, image_ref: imageRef });
      if (!response.ok) {
        throw new Agent37Error(
          `agent37 create template ${name} -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
      return toTemplate(templateSchema.parse(await response.json()));
    },

    async updateTemplate({ name, imageRef }) {
      const response = await request('PATCH', `/templates/${encodeURIComponent(name)}`, {
        image_ref: imageRef,
      });
      if (!response.ok) {
        throw new Agent37Error(
          `agent37 update template ${name} -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
      return toTemplate(templateSchema.parse(await response.json()));
    },
  };
}
