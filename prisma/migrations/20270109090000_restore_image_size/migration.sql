-- A restore's new image may be larger than its Volume.
ALTER TABLE "RestoreRun" ADD COLUMN "imageSize" INTEGER;
-- What a Volume Backup's files take beyond the Volume they came from.
ALTER TABLE "BackupArtifact" ADD COLUMN "excessBytes" BIGINT;
