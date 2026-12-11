-- The size of a Test restore's throwaway image, which is worked out per Backup.
ALTER TABLE "BackupVerification" ADD COLUMN "volumeBytes" BIGINT;
