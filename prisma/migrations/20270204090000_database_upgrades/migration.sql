-- Every database engine moves to another version the way PostgreSQL does.
ALTER TABLE "PostgresUpgrade" RENAME TO "DatabaseUpgrade";
ALTER TABLE "DatabaseUpgrade" RENAME COLUMN "fromMajor" TO "fromVersion";
ALTER TABLE "DatabaseUpgrade" RENAME COLUMN "toMajor" TO "toVersion";
ALTER TABLE "DatabaseUpgrade"
    ALTER COLUMN "fromVersion" SET DATA TYPE TEXT USING "fromVersion"::TEXT,
    ALTER COLUMN "toVersion" SET DATA TYPE TEXT USING "toVersion"::TEXT,
    ADD COLUMN "fromImage" TEXT,
    ADD COLUMN "toImage" TEXT,
    ADD COLUMN "previousHandle" TEXT,
    ADD COLUMN "deploymentId" TEXT;

ALTER TABLE "DatabaseUpgrade" RENAME CONSTRAINT "PostgresUpgrade_pkey" TO "DatabaseUpgrade_pkey";
ALTER TABLE "DatabaseUpgrade" RENAME CONSTRAINT "PostgresUpgrade_appId_fkey" TO "DatabaseUpgrade_appId_fkey";
ALTER TABLE "DatabaseUpgrade" RENAME CONSTRAINT "PostgresUpgrade_volumeId_fkey" TO "DatabaseUpgrade_volumeId_fkey";
ALTER TABLE "DatabaseUpgrade" RENAME CONSTRAINT "PostgresUpgrade_snapshotId_fkey" TO "DatabaseUpgrade_snapshotId_fkey";
ALTER TABLE "DatabaseUpgrade" RENAME CONSTRAINT "PostgresUpgrade_undoOfId_fkey" TO "DatabaseUpgrade_undoOfId_fkey";

ALTER INDEX "PostgresUpgrade_activeAppId_key" RENAME TO "DatabaseUpgrade_activeAppId_key";
ALTER INDEX "PostgresUpgrade_replacementHandle_key" RENAME TO "DatabaseUpgrade_replacementHandle_key";
ALTER INDEX "PostgresUpgrade_undoOfId_key" RENAME TO "DatabaseUpgrade_undoOfId_key";
ALTER INDEX "PostgresUpgrade_appId_createdAt_idx" RENAME TO "DatabaseUpgrade_appId_createdAt_idx";
ALTER INDEX "PostgresUpgrade_volumeId_idx" RENAME TO "DatabaseUpgrade_volumeId_idx";
ALTER INDEX "PostgresUpgrade_snapshotId_idx" RENAME TO "DatabaseUpgrade_snapshotId_idx";
ALTER INDEX "PostgresUpgrade_status_idx" RENAME TO "DatabaseUpgrade_status_idx";

CREATE UNIQUE INDEX "DatabaseUpgrade_deploymentId_key" ON "DatabaseUpgrade"("deploymentId");
