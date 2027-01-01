import * as z from "zod";

export const backupApiZodModel = z.object({
    id: z.string(),
    schedule: z.string(),
    status: z.enum(["PENDING", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"]),
    /** SCHEDULED, MANUAL, or taken before a restore. */
    trigger: z.string(),
    createdAt: z.date(),
    finishedAt: z.date().nullable(),
    sizeBytes: z.number().nullable(),
    /** Whether its latest restore test passed; null before one ran. */
    verified: z.boolean().nullable(),
    error: z.string().nullable(),
});

const backupScheduleApiZodModel = z.object({
    name: z.string(),
    kind: z.enum(["DATABASE_LOGICAL", "POSTGRES_PHYSICAL", "VOLUME"]),
    schedule: z.string(),
    enabled: z.boolean(),
    /** An enabled database schedule waits for the App to start again. */
    databaseStopped: z.boolean().optional(),
    storage: z.string(),
    /** For a Continuous PostgreSQL schedule, the time until which its latest passed Test restore held every write. */
    restorableUpTo: z.date().nullable(),
});

export const appBackupsApiZodModel = z.object({
    schedules: z.array(backupScheduleApiZodModel),
    backups: z.array(backupApiZodModel),
});

/**
 * Where a Continuous PostgreSQL Restore to the latest data replayed to: STOP, where the Restore stopped the database,
 * with every commit until then; ARCHIVE, the newest data its Backups can restore, when the database had not shut down
 * cleanly or its Server was lost.
 */
export const recoveredToZodModel = z.enum(["STOP", "ARCHIVE"]);

export const restoreApiZodModel = z.object({
    id: z.string(),
    backupId: z.string(),
    status: z.enum(["PREPARING", "PENDING", "RUNNING", "FINALIZING", "CANCELLING", "COMPLETED", "FAILED", "CANCELLED"]),
    /** The Backup of the data the Restore replaces, taken first; restoring it undoes the Restore. */
    safetyBackupId: z.string().nullable(),
    createdAt: z.date(),
    finishedAt: z.date().nullable(),
    /** For a Continuous PostgreSQL Restore, the time of the last transaction the restored data holds. */
    recoveredAt: z.date().nullable(),
    /** For a Continuous PostgreSQL Restore, the time until which the restored data holds every write. */
    completeUntil: z.date().nullable(),
    /** For a Continuous PostgreSQL Restore, the WAL position its replay ended at. */
    recoveredLsn: z.string().nullable(),
    recoveredTo: recoveredToZodModel.nullable(),
    error: z.string().nullable(),
});

export type BackupApiModel = z.infer<typeof backupApiZodModel>;
export type RestoreApiModel = z.infer<typeof restoreApiZodModel>;
export type AppBackupsApiModel = z.infer<typeof appBackupsApiZodModel>;
