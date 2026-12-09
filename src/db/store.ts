import { and, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/neon-http';
import type {
  InstallationRecord,
  JobRecord,
  JobStatus,
  JobStore,
} from '../service/on-workflow-job';
import { installations, type JobRow, jobs } from './schema';

/** Drizzle adapter for JobStore. All timestamps travel as epoch ms in the domain. */

export type DbStore = JobStore & {
  listInstallations(): Promise<InstallationRecord[]>;
  listJobsByVmNames(installationId: number, vmNames: string[]): Promise<JobRecord[]>;
};

const toRecord = (row: JobRow): JobRecord => ({
  jobId: row.jobId,
  installationId: row.installationId,
  repo: row.repo,
  vmName: row.vmName ?? '',
  spec: row.spec ?? { cpu: 0, mem: 0, disk: 0 },
  status: row.status,
  skipReason: row.skipReason,
  queuedAt: row.queuedAt.getTime(),
  startedAt: row.startedAt === null ? null : row.startedAt.getTime(),
  completedAt: row.completedAt === null ? null : row.completedAt.getTime(),
  minutes: row.minutes,
});

export function createDbStore(databaseUrl: string): DbStore {
  const db = drizzle(databaseUrl);

  return {
    async getInstallation(installationId) {
      const rows = await db
        .select()
        .from(installations)
        .where(eq(installations.id, installationId));
      const row = rows[0];
      if (row === undefined) return null;
      return {
        id: row.id,
        agent37KeyCiphertext: row.agent37KeyCiphertext,
        maxVms: row.maxVms,
        allowPublicRepos: row.allowPublicRepos,
        enabled: row.enabled,
      };
    },

    async listInstallations() {
      const rows = await db.select().from(installations).where(eq(installations.enabled, true));
      return rows.map((row) => ({
        id: row.id,
        agent37KeyCiphertext: row.agent37KeyCiphertext,
        maxVms: row.maxVms,
        allowPublicRepos: row.allowPublicRepos,
        enabled: row.enabled,
      }));
    },

    async countRunningVms(installationId) {
      const rows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(jobs)
        .where(
          and(
            eq(jobs.installationId, installationId),
            inArray(jobs.status, ['starting', 'running'] satisfies JobStatus[]),
          ),
        );
      return rows[0]?.count ?? 0;
    },

    async getJob(jobId) {
      const rows = await db.select().from(jobs).where(eq(jobs.jobId, jobId));
      const row = rows[0];
      return row === undefined ? null : toRecord(row);
    },

    async listJobsByVmNames(installationId, vmNames) {
      if (vmNames.length === 0) return [];
      const rows = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.installationId, installationId), inArray(jobs.vmName, vmNames)));
      return rows.map(toRecord);
    },

    async saveJob(record) {
      await db
        .insert(jobs)
        .values({
          jobId: record.jobId,
          installationId: record.installationId,
          repo: record.repo,
          vmName: record.vmName === '' ? null : record.vmName,
          spec: record.spec,
          status: record.status,
          skipReason: record.skipReason,
          queuedAt: new Date(record.queuedAt),
          startedAt: record.startedAt === null ? null : new Date(record.startedAt),
          completedAt: record.completedAt === null ? null : new Date(record.completedAt),
          minutes: record.minutes,
        })
        .onConflictDoUpdate({
          target: jobs.jobId,
          set: {
            status: record.status,
            vmName: record.vmName === '' ? null : record.vmName,
            skipReason: record.skipReason,
          },
        });
    },

    async updateJob(jobId, patch) {
      const set: Record<string, unknown> = {};
      if (patch.status !== undefined) set.status = patch.status;
      if (patch.vmName !== undefined) set.vmName = patch.vmName === '' ? null : patch.vmName;
      if (patch.startedAt !== undefined) {
        set.startedAt = patch.startedAt === null ? null : new Date(patch.startedAt);
      }
      if (patch.completedAt !== undefined) {
        set.completedAt = patch.completedAt === null ? null : new Date(patch.completedAt);
      }
      if (patch.minutes !== undefined) set.minutes = patch.minutes;
      if (Object.keys(set).length === 0) return;
      await db.update(jobs).set(set).where(eq(jobs.jobId, jobId));
    },
  };
}
