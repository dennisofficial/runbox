import { z } from 'zod';

/** Pure parts of the GitHub App registration: env, manifest, target URL and state check. */

const registerEnvSchema = z.object({
  PORT: z.coerce.number().int().positive(),
  PUBLIC_URL: z.url(),
  WEBHOOK_URL: z.url(),
  APP_NAME: z.string().min(1),
  OUT_FILE: z.string().min(1),
  GITHUB_ORG: z.string().min(1).optional(),
});

export type RegisterEnv = {
  port: number;
  publicUrl: string;
  webhookUrl: string;
  appName: string;
  outFile: string;
  githubOrg: string | null;
};

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

/** Every value is required except GITHUB_ORG: a missing one is a startup error. */
export function loadRegisterEnv(
  source: Record<string, string | undefined> = process.env,
): RegisterEnv {
  const parsed = registerEnvSchema.safeParse(source);
  if (!parsed.success) {
    const keys = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`invalid register-app environment: ${keys}`);
  }
  const data = parsed.data;
  return {
    port: data.PORT,
    publicUrl: trimTrailingSlash(data.PUBLIC_URL),
    webhookUrl: data.WEBHOOK_URL,
    appName: data.APP_NAME,
    outFile: data.OUT_FILE,
    githubOrg: data.GITHUB_ORG ?? null,
  };
}

/** The exact set src/github/app.ts calls: JIT runner config, actions reads, repositories list. */
export const RUNBOX_PERMISSIONS = {
  administration: 'write',
  actions: 'read',
  metadata: 'read',
} as const;

export const RUNBOX_URL = 'https://github.com/dennisofficial/runbox';

export type AppManifest = {
  name: string;
  url: string;
  hook_attributes: { url: string; active: boolean };
  redirect_url: string;
  public: boolean;
  default_events: string[];
  default_permissions: Record<string, string>;
};

export function buildManifest(input: {
  appName: string;
  webhookUrl: string;
  publicUrl: string;
}): AppManifest {
  return {
    name: input.appName,
    url: RUNBOX_URL,
    hook_attributes: { url: input.webhookUrl, active: true },
    redirect_url: `${trimTrailingSlash(input.publicUrl)}/callback`,
    public: false,
    default_events: ['workflow_job'],
    default_permissions: { ...RUNBOX_PERMISSIONS },
  };
}

export function manifestTargetUrl(org: string | null): string {
  if (org === null) return 'https://github.com/settings/apps/new';
  return `https://github.com/organizations/${org}/settings/apps/new`;
}

export function checkState(expected: string, actual: string | null): boolean {
  return actual !== null && actual.length > 0 && actual === expected;
}
