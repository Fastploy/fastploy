import * as z from "zod";
import { recoveredToZodModel } from "./backup-api.model";

const restoreRowZodModel = z.object({
    id: z.string(),
    status: z.string(),
    errorMessage: z.string().nullish(),
    createdAt: z.string(),
    preRestoreArtifactId: z.string().optional(),
    /** Undo restore applies: the restore changed the data, and the copy saved before it is still there. */
    undoable: z.boolean(),
    targetAppId: z.string().optional(),
    /** A restore into a database Fastploy added for it: that database's name. */
    newDatabaseName: z.string().optional(),
    /** A Continuous PostgreSQL restore: the time of the last transaction the restored database holds. */
    recoveredAt: z.string().optional(),
    /** A Continuous PostgreSQL restore: the time until which the restored database holds every write. */
    completeUntil: z.string().optional(),
    /** A Continuous PostgreSQL restore: the WAL position its replay ended at. */
    recoveredTo: recoveredToZodModel.optional(),
});

const verificationRowZodModel = z.object({
    id: z.string(),
    status: z.string(),
    createdAt: z.string(),
    durationMs: z.number().optional(),
    restoredSizeBytes: z.string().optional(),
    tableCount: z.number().optional(),
    schemaCount: z.number().optional(),
    /** A Volume Backup's Test restore: the files it wrote, each checked against the Backup's manifest. */
    fileCount: z.number().optional(),
    restoreVerified: z.boolean(),
    /** A Continuous PostgreSQL Test restore that replayed WAL: the time of the last transaction it replayed. */
    recoveredAt: z.string().optional(),
    errorMessage: z.string().optional(),
});

/**
 * Why a Backup its schedule's rule alone would delete is still there: a restore or Test restore uses it (IN_USE), it is
 * the newest Backup a Test restore passed (TESTED), or a Backup that stays builds on it (NEEDED). DUE goes the next
 * time retention runs, after the schedule's next Backup.
 */
const pastRetentionZodModel = z.enum(["IN_USE", "TESTED", "NEEDED", "DUE"]);
export type PastRetention = z.infer<typeof pastRetentionZodModel>;

const runRowZodModel = z.object({
    id: z.string(),
    status: z.string(),
    trigger: z.string(),
    createdAt: z.string(),
    finishedAt: z.string().optional(),
    errorMessage: z.string().nullable(),
    attemptCount: z.number(),
    durationMs: z.number().optional(),
    artifact: z
        .object({
            id: z.string(),
            kind: z.string(),
            restoreBlockedReason: z.string().optional(),
            /** Why a Continuous PostgreSQL's Backup can't restore the latest data, though it restores to a time. */
            latestBlockedReason: z.string().optional(),
            sizeBytes: z.string().optional(),
            rawSizeBytes: z.string().optional(),
            completedAt: z.string().optional(),
            lastVerifiedAt: z.string().optional(),
            /** Set on a Backup the schedule's rule alone would delete. */
            pastRetention: pastRetentionZodModel.optional(),
            restores: z.array(restoreRowZodModel),
            verifications: z.array(verificationRowZodModel),
        })
        .optional(),
});

/** Times are ISO 8601 strings. */
export const backupPolicyRowZodModel = z.object({
    id: z.string(),
    name: z.string(),
    kind: z.string(),
    schedule: z.string(),
    enabled: z.boolean(),
    /** An enabled database schedule waits for the App to start again. */
    databaseStopped: z.boolean().optional(),
    retentionMode: z.string(),
    retentionCount: z.number().nullable(),
    retentionDays: z.number().nullable(),
    keepHourly: z.number().nullable(),
    keepDaily: z.number().nullable(),
    keepWeekly: z.number().nullable(),
    keepMonthly: z.number().nullable(),
    keepYearly: z.number().nullable(),
    maxAttempts: z.number(),
    appId: z.string().optional(),
    volumeId: z.string().optional(),
    /** The Stack whose fastploy.yaml sets this schedule; a change here lasts until the file applies again. */
    fileStack: z.string().optional(),
    /** Its App's Project; none once the App is deleted. */
    projectId: z.string().optional(),
    /** Its Environment, which outlives its App: where a restore into a new database goes unless another is chosen. */
    environmentId: z.string().optional(),
    appName: z.string(),
    /** Its App's Server was lost, as all three signals confirmed: Restore on another Server is offered. */
    serverLost: z.boolean().optional(),
    projectName: z.string(),
    databaseEngine: z.string().optional(),
    /** A Continuous PostgreSQL schedule: the time until which its latest passed Test restore held every write. */
    restorableUpTo: z.string().optional(),
    storageName: z.string(),
    /** Kept in Fastploy Backups, not in a Storage Connection of the Organization's own. */
    managedStorage: z.boolean(),
    /** Its latest Test restore, while it failed and the schedule still tests its Backups. */
    failedTest: z.object({ at: z.string(), errorMessage: z.string().nullable() }).optional(),
    /** When its schedule takes the next Backup; none while it is paused or deleted. */
    nextRunAt: z.string().optional(),
    runs: z.array(runRowZodModel),
});
export type BackupPolicyRow = z.infer<typeof backupPolicyRowZodModel>;
