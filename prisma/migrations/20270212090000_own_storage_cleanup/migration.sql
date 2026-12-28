-- A deleted schedule's Backups on a person's own storage are deleted until that worked, and an Alert says while it
-- does not. A deleted Storage Connection keeps its row, without its keys, for the deleted schedules that name it.

-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'BACKUP_CLEANUP_FAILED';

-- AlterTable
ALTER TABLE "BackupPolicy" ADD COLUMN "storageClearedAt" TIMESTAMP(3), ADD COLUMN "storageProblem" TEXT;

-- AlterTable
ALTER TABLE "ObjectStorageConnection" ADD COLUMN "deletedAt" TIMESTAMP(3);
