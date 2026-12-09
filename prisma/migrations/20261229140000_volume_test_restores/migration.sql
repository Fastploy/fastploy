-- Scheduled Test restores of Volume Backups (plan RT-48): a Test restore writes a throwaway image on the Volume's
-- Server and checks it against what the Backup recorded.
ALTER TABLE "BackupArtifact" ADD COLUMN "fileCount" INTEGER,
ADD COLUMN "fileBytes" BIGINT;

ALTER TABLE "BackupVerification" ADD COLUMN "fileCount" INTEGER,
ADD COLUMN "volumeHandle" TEXT,
ADD COLUMN "serverId" TEXT;

CREATE UNIQUE INDEX "BackupVerification_volumeHandle_key" ON "BackupVerification"("volumeHandle");
CREATE INDEX "BackupVerification_serverId_idx" ON "BackupVerification"("serverId");
ALTER TABLE "BackupVerification" ADD CONSTRAINT "BackupVerification_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Volume schedules could not test their Backups before: each now tests its latest Backup every Sunday at 04:30 UTC.
UPDATE "BackupPolicy" SET "verificationMode" = 'SCHEDULED', "verificationSchedule" = '30 4 * * 0'
WHERE "kind" = 'VOLUME' AND "verificationMode" = 'MANUAL';
