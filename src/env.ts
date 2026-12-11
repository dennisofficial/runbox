import { z } from 'zod';
import { parsePerfSchedule } from './core/perf-schedule';
import type { PerfSetting } from './core/vm-type';

/** Every value is required unless it says otherwise: a missing required value is a startup error. */

const envSchema = z
  .object({
    GITHUB_APP_ID: z.coerce.number().int().positive(),
    GITHUB_APP_PRIVATE_KEY: z.string().min(1),
    GITHUB_WEBHOOK_SECRET: z.string().min(1),
    AGENT37_API_KEY: z.string().min(1),
    RUNBOX_TEMPLATE: z.string().min(1),
    RUNBOX_MAX_VMS: z.coerce.number().int().positive(),
    // Optional: how a new VM picks its type; unset means every VM is a plain `vm`.
    RUNBOX_PERF_MODE: z.enum(['always', 'schedule', 'off']).optional(),
    // Required only for `schedule`; validated whenever it is set, even if the mode ignores it.
    RUNBOX_PERF_SCHEDULE: z.string().optional(),
    RUNBOX_ALLOW_PUBLIC_REPOS: z.enum(['true', 'false']).transform((value) => value === 'true'),
    CRON_SECRET: z.string().min(1),
  })
  .superRefine((data, ctx) => {
    if (data.RUNBOX_PERF_SCHEDULE !== undefined) {
      try {
        parsePerfSchedule(data.RUNBOX_PERF_SCHEDULE);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: ['RUNBOX_PERF_SCHEDULE'],
          message: (error as Error).message,
        });
      }
    }
    if (data.RUNBOX_PERF_MODE === 'schedule' && data.RUNBOX_PERF_SCHEDULE === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['RUNBOX_PERF_SCHEDULE'],
        message: 'required when RUNBOX_PERF_MODE=schedule',
      });
    }
  });

type ParsedEnv = z.infer<typeof envSchema>;

export type Env = ParsedEnv & { perfSetting: PerfSetting };

const perfSettingFrom = (data: ParsedEnv): PerfSetting => {
  const setting = data.RUNBOX_PERF_MODE ?? 'off';
  if (setting === 'always') return { mode: 'always' };
  if (setting === 'off') return { mode: 'off' };
  // superRefine guarantees a valid schedule string here.
  return { mode: 'schedule', schedule: parsePerfSchedule(data.RUNBOX_PERF_SCHEDULE ?? '') };
};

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
    perfSetting: perfSettingFrom(parsed.data),
  };
}
