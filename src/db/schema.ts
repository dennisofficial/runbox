import { bigint, boolean, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import type { RunnerSpec } from '../core/label';
import type { JobStatus } from '../service/on-workflow-job';

export const installations = pgTable('installations', {
  /** GitHub installation id. */
  id: integer('id').primaryKey(),
  accountLogin: text('account_login').notNull(),
  agent37KeyCiphertext: text('agent37_key_ciphertext'),
  maxVms: integer('max_vms').notNull().default(10),
  allowPublicRepos: boolean('allow_public_repos').notNull().default(false),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const jobs = pgTable('jobs', {
  jobId: bigint('job_id', { mode: 'number' }).primaryKey(),
  installationId: integer('installation_id').notNull(),
  repo: text('repo').notNull(),
  vmName: text('vm_name'),
  spec: jsonb('spec').$type<RunnerSpec | null>(),
  status: text('status').$type<JobStatus>().notNull(),
  skipReason: text('skip_reason'),
  queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  minutes: integer('minutes'),
});

export type InstallationRow = typeof installations.$inferSelect;
export type JobRow = typeof jobs.$inferSelect;
