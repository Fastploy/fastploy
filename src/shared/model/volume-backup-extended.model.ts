import type { BackupPolicy, BackupRun, ObjectStorageConnection } from "@prisma/client";

/** A Backup schedule as a page reads it, without its recovery key and what only the worker keeps on it. */
export type BackupScheduleModel = Omit<
    BackupPolicy,
    "encryptedRecoveryKey" | "walGeneration" | "walGenerationAt" | "byDefault" | "storageClearedAt" | "storageProblem"
>;

/** With its Storage Connection's name and kind, its latest Backup, and when its next one runs. */
export type VolumeBackupExtendedModel = BackupScheduleModel & {
    storageConnection: Pick<ObjectStorageConnection, "name" | "managed">;
    lastRun: Pick<BackupRun, "status" | "createdAt" | "finishedAt"> | null;
    databaseStopped?: boolean;
    nextRunAt: Date | null;
};
