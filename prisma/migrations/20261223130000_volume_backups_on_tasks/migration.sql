-- RT-48: Volume snapshots, restore points and Volume Backups on Agent tasks; Longhorn's backups are gone.

-- AlterTable
ALTER TABLE "RestoreRun" ADD COLUMN     "preRestoreSnapshotId" TEXT,
ADD COLUMN     "replacementHandle" TEXT,
ADD COLUMN     "sourceSnapshotId" TEXT,
ADD COLUMN     "volumePhase" TEXT,
ALTER COLUMN "artifactId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "VolumeSnapshot" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "volumeId" TEXT,
    "handle" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "label" TEXT,
    "sizeBytes" BIGINT,
    "blockedMicroseconds" INTEGER,
    "error" TEXT,
    "backupRunId" TEXT,
    "readyAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VolumeSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VolumeSnapshot_name_key" ON "VolumeSnapshot"("name");

-- CreateIndex
CREATE UNIQUE INDEX "VolumeSnapshot_backupRunId_key" ON "VolumeSnapshot"("backupRunId");

-- CreateIndex
CREATE INDEX "VolumeSnapshot_volumeId_idx" ON "VolumeSnapshot"("volumeId");

-- CreateIndex
CREATE INDEX "VolumeSnapshot_serverId_state_idx" ON "VolumeSnapshot"("serverId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "RestoreRun_replacementHandle_key" ON "RestoreRun"("replacementHandle");

-- CreateIndex
CREATE INDEX "RestoreRun_sourceSnapshotId_idx" ON "RestoreRun"("sourceSnapshotId");

-- CreateIndex
CREATE INDEX "RestoreRun_preRestoreSnapshotId_idx" ON "RestoreRun"("preRestoreSnapshotId");

-- AddForeignKey
ALTER TABLE "VolumeSnapshot" ADD CONSTRAINT "VolumeSnapshot_volumeId_fkey" FOREIGN KEY ("volumeId") REFERENCES "AppVolume"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VolumeSnapshot" ADD CONSTRAINT "VolumeSnapshot_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VolumeSnapshot" ADD CONSTRAINT "VolumeSnapshot_backupRunId_fkey" FOREIGN KEY ("backupRunId") REFERENCES "BackupRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_sourceSnapshotId_fkey" FOREIGN KEY ("sourceSnapshotId") REFERENCES "VolumeSnapshot"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_preRestoreSnapshotId_fkey" FOREIGN KEY ("preRestoreSnapshotId") REFERENCES "VolumeSnapshot"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Longhorn kept the Volume Backups made before: none of them can be read or restored any more.
UPDATE "BackupArtifact" SET "deletedAt" = CURRENT_TIMESTAMP WHERE "kind" = 'VOLUME' AND "objectKey" IS NULL AND "deletedAt" IS NULL;
