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

/**
 * The list response. The API documents no continuation today (probed 2026-12-17: `limit`, `cursor`,
 * `offset` and `page` are ignored and no `Link` or `x-next` header is sent), but the optional
 * fields are read so a continuation the API starts sending is followed instead of truncated.
 */
const listSchema = z.object({
  data: z.array(instanceSchema),
  next: z.string().nullish(),
  next_cursor: z.string().nullish(),
  has_more: z.boolean().nullish(),
});

const PAGE_SIZE = 200;
/** 10,000 instances: far above any workspace, so stopping earlier means the API is not advancing. */
const MAX_PAGES = 50;

const execSchema = z.object({
  exit_code: z.number(),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
});

/** The next list request, or null when the response carries no continuation. */
const nextListPath = (page: z.infer<typeof listSchema>): string | null => {
  if (typeof page.next === 'string' && page.next !== '') {
    const url = new URL(page.next, 'https://api.agent37.com/v1/');
    return `${url.pathname.replace(/^\/v1/, '')}${url.search}`;
  }
  if (typeof page.next_cursor === 'string' && page.next_cursor !== '') {
    return `/instances?limit=${PAGE_SIZE}&cursor=${encodeURIComponent(page.next_cursor)}`;
  }
  return null;
};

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
    config: {
      headers?: Record<string, string>;
      retry?: (status: number) => boolean;
      sandbox?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> => {
    const { headers, retry = RETRYABLE, sandbox, signal } = config;
    const url = sandbox ? 'https://sandbox.agent37.app/v1' : baseUrl;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await doFetch(`${url}${path}`, {
          method,
          redirect: 'error',
          headers: {
            ...(sandbox
              ? { 'X-Agent37-Key': options.apiKey }
              : { authorization: `Bearer ${options.apiKey}` }),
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
        { headers: { 'idempotency-key': idempotencyKey }, retry: (status) => status === 429 },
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
      // A bounded exec abandons a VM that never answers instead of hanging on it.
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
        { sandbox: true, retry: () => false, signal },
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

    async listVms({ prefix }) {
      // The workspace is shared with other deployments and services, so a single page can hold
      // none of this deployment's VMs while they still exist on later pages.
      const vms: Agent37Vm[] = [];
      const seen = new Set<string>();
      let path = `/instances?limit=${PAGE_SIZE}`;
      for (let page = 1; ; page += 1) {
        const response = await request('GET', path);
        if (!response.ok) {
          throw new Agent37Error(
            `agent37 list -> ${response.status} ${await response.text()}`,
            response.status,
          );
        }
        const parsed = listSchema.parse(await response.json());
        let added = 0;
        for (const instance of parsed.data) {
          if (seen.has(instance.id)) continue;
          seen.add(instance.id);
          added += 1;
          if (instance.name?.startsWith(prefix) ?? false) vms.push(toVm(instance, ''));
        }
        const next = nextListPath(parsed);
        if (next === null) {
          // A partial list would make callers think VMs are gone, so refuse to guess.
          if (parsed.has_more === true) {
            throw new Agent37Error('agent37 list -> has_more without a cursor', response.status);
          }
          return vms;
        }
        if (added === 0) {
          throw new Agent37Error(
            `agent37 list -> page ${page} added no new instances`,
            response.status,
          );
        }
        if (page === MAX_PAGES) {
          throw new Agent37Error(`agent37 list -> more than ${MAX_PAGES} pages`, response.status);
        }
        path = next;
      }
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
