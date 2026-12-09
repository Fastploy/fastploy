import type { BackupPolicy, ObjectStorageConnection } from "@prisma/client";

/** No recovery key: only the Storage Connection's name and kind. */
export type VolumeBackupExtendedModel = Omit<
    BackupPolicy,
    "encryptedRecoveryKey" | "walGeneration" | "walGenerationAt" | "byDefault"
> & {
    storageConnection: Pick<ObjectStorageConnection, "name" | "managed">;
};
