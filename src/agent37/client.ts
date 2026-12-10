import { z } from 'zod';
import type { RunnerSpec } from '../core/label';
import type { VmType } from '../core/vm-type';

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
    /** `vm` bills 2.5x the default compute rate; `performance` bills 4x on dedicated cores. */
    type: VmType;
    env: Record<string, string>;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }): Promise<Agent37Vm>;
  exec(
    id: string,
    command: string,
    options?: { timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  deleteVm(id: string): Promise<void>;
  /** Starts a stopped VM. Returns once the API has accepted the start (the VM may still boot). */
  startVm(id: string): Promise<void>;
  /** Stops a running VM. A stopped VM bills disk only and frees its memory quota. */
  stopVm(id: string): Promise<void>;
  /** Merges keys into a VM's metadata, for recording the claim on a pool VM. */
  updateMetadata(id: string, metadata: Record<string, string>): Promise<void>;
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
    /** The API `code` from the JSON error body, e.g. `instance_limit_reached`, when present. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'Agent37Error';
  }
}

/** Reads the API error code out of a JSON error body (`{code}` or `{error:{code}}`). */
export function parseErrorCode(text: string): string | null {
  try {
    const body = JSON.parse(text) as unknown;
    if (typeof body === 'string') return body;
    if (body === null || typeof body !== 'object') return null;
    const record = body as Record<string, unknown>;
    if (typeof record.code === 'string') return record.code;
    const error = record.error;
    if (typeof error === 'string') return error;
    if (error !== null && typeof error === 'object') {
      const inner = (error as Record<string, unknown>).code;
      if (typeof inner === 'string') return inner;
    }
  } catch {
    // Not JSON: no structured code.
  }
  return null;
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
    retry: (status: number) => boolean = RETRYABLE,
    signal?: AbortSignal,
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
          ...(signal === undefined ? {} : { signal }),
        });
        if (!retry(response.status) || attempt === maxAttempts) return response;
        lastError = new Error(`agent37 ${method} ${path} -> ${response.status}`);
      } catch (error) {
        lastError = error;
        if (signal?.aborted || attempt === maxAttempts) throw error;
      }
      await sleep(500 * 2 ** (attempt - 1));
    }
    throw lastError instanceof Error ? lastError : new Error('agent37 request failed');
  };

  return {
    async createVm({ name, spec, type, env, metadata, idempotencyKey }) {
      // Create retries only on 429. A 503 `no_capacity` must not enter a backoff loop here: the
      // job stays queued and the minute reconcile retries it when capacity frees.
      const response = await request(
        'POST',
        '/instances',
        {
          template: options.template,
          type,
          region: 'us',
          resources: toResources(spec),
          name,
          metadata,
          env,
          auto_sleep: false,
          network: 'allow-all',
        },
        { 'idempotency-key': idempotencyKey },
        (status) => status === 429,
      );
      if (!response.ok) {
        const text = await response.text();
        throw new Agent37Error(
          `agent37 create ${name} -> ${response.status} ${text}`,
          response.status,
          parseErrorCode(text),
        );
      }
      return toVm(instanceSchema.parse(await response.json()), name);
    },

    async exec(id, command, options) {
      // A bounded exec lets a claim abandon a VM that never answers instead of hanging on it.
      const seconds =
        options?.timeoutMs === undefined
          ? undefined
          : Math.max(1, Math.ceil(options.timeoutMs / 1000));
      const signal =
        options?.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
      const response = await request(
        'POST',
        `/instances/${id}/exec`,
        seconds === undefined ? { command } : { command, timeout: seconds },
        {},
        () => false,
        signal,
      );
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

    async startVm(id) {
      // 200 when it starts, 202 while it relocates. Both mean the start was accepted.
      const response = await request('POST', `/instances/${id}/start`);
      if (!response.ok) {
        throw new Agent37Error(
          `agent37 start ${id} -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
    },

    async stopVm(id) {
      const response = await request('POST', `/instances/${id}/stop`);
      if (!response.ok && response.status !== 404) {
        throw new Agent37Error(
          `agent37 stop ${id} -> ${response.status} ${await response.text()}`,
          response.status,
        );
      }
    },

    async updateMetadata(id, metadata) {
      // PATCH merges metadata keys; a not-found VM is not an error for best-effort bookkeeping.
      const response = await request('PATCH', `/instances/${id}`, { metadata });
      if (!response.ok && response.status !== 404) {
        throw new Agent37Error(
          `agent37 metadata ${id} -> ${response.status} ${await response.text()}`,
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
