-- A schedule's Backups and their recovery key outlive its Environment, App and Volume.

-- DropForeignKey
ALTER TABLE "BackupPolicy" DROP CONSTRAINT "BackupPolicy_environmentId_fkey";
ALTER TABLE "BackupPolicy" DROP CONSTRAINT "BackupPolicy_appId_fkey";
ALTER TABLE "BackupPolicy" DROP CONSTRAINT "BackupPolicy_volumeId_fkey";

-- AddForeignKey
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_volumeId_fkey" FOREIGN KEY ("volumeId") REFERENCES "AppVolume"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A deletion that waits for its last Backup, or kept the Volume because that failed.
-- AlterTable
ALTER TABLE "AppVolume" ADD COLUMN     "deletionError" TEXT,
ADD COLUMN     "deletionRequestedAt" TIMESTAMP(3);
