-- The time until which a restored Continuous PostgreSQL holds every commit: later than its last commit when its stream
-- confirmed that the database wrote nothing after it. Earlier restores know only their last commit.

-- AlterTable
ALTER TABLE "BackupVerification" ADD COLUMN     "completeUntil" TIMESTAMP(3);
UPDATE "BackupVerification" SET "completeUntil" = "recoveredAt";

-- AlterTable
ALTER TABLE "RestoreRun" ADD COLUMN     "completeUntil" TIMESTAMP(3);
UPDATE "RestoreRun" SET "completeUntil" = "recoveredAt";

-- AlterTable
ALTER TABLE "ServerLossRecovery" ADD COLUMN     "completeUntil" TIMESTAMP(3);
UPDATE "ServerLossRecovery" SET "completeUntil" = "lastCommitAt";
