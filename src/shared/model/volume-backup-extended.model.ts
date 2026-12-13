import type { BackupPolicy, BackupRun, ObjectStorageConnection } from "@prisma/client";

/** No recovery key: only the Storage Connection's name and kind, its latest Backup, and when its next one runs. */
export type VolumeBackupExtendedModel = Omit<
    BackupPolicy,
    "encryptedRecoveryKey" | "walGeneration" | "walGenerationAt" | "byDefault"
> & {
    storageConnection: Pick<ObjectStorageConnection, "name" | "managed">;
    lastRun: Pick<BackupRun, "status" | "createdAt" | "finishedAt"> | null;
    nextRunAt: Date | null;
};
