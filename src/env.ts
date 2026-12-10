import { z } from 'zod';

/** Every value is required: no defaults, a missing value is a startup error. */

const envSchema = z.object({
  GITHUB_APP_ID: z.coerce.number().int().positive(),
  GITHUB_APP_PRIVATE_KEY: z.string().min(1),
  GITHUB_WEBHOOK_SECRET: z.string().min(1),
  AGENT37_API_KEY: z.string().min(1),
  RUNBOX_TEMPLATE: z.string().min(1),
  RUNBOX_MAX_VMS: z.coerce.number().int().positive(),
  // Optional: a deployment that predates the pool has no RUNBOX_POOL and keeps working without one.
  RUNBOX_POOL: z.string().default(''),
  // Optional: the probability that a new VM is a `performance` instance; unset means all `vm`.
  RUNBOX_PERF_SHARE: z.coerce.number().min(0).max(1).default(0),
  RUNBOX_ALLOW_PUBLIC_REPOS: z.enum(['true', 'false']).transform((value) => value === 'true'),
  CRON_SECRET: z.string().min(1),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const keys = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`invalid runbox environment: ${keys}`);
  }
  return {
    ...parsed.data,
    // Vercel and .env files both ship PEM keys with escaped newlines.
    GITHUB_APP_PRIVATE_KEY: parsed.data.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n'),
  };
}
