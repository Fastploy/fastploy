-- RT-44b: PostgreSQL major version upgrades in place, with Undo.

-- CreateTable
CREATE TABLE "PostgresUpgrade" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "volumeId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fromMajor" INTEGER NOT NULL,
    "toMajor" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "phase" TEXT NOT NULL,
    "activeAppId" TEXT,
    "replacementHandle" TEXT NOT NULL,
    "snapshotId" TEXT,
    "undoOfId" TEXT,
    "taskId" TEXT,
    "error" TEXT,
    "requestedBy" TEXT,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PostgresUpgrade_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PostgresUpgrade_activeAppId_key" ON "PostgresUpgrade"("activeAppId");

-- CreateIndex
CREATE UNIQUE INDEX "PostgresUpgrade_replacementHandle_key" ON "PostgresUpgrade"("replacementHandle");

-- CreateIndex
CREATE UNIQUE INDEX "PostgresUpgrade_undoOfId_key" ON "PostgresUpgrade"("undoOfId");

-- CreateIndex
CREATE INDEX "PostgresUpgrade_appId_createdAt_idx" ON "PostgresUpgrade"("appId", "createdAt");

-- CreateIndex
CREATE INDEX "PostgresUpgrade_volumeId_idx" ON "PostgresUpgrade"("volumeId");

-- CreateIndex
CREATE INDEX "PostgresUpgrade_snapshotId_idx" ON "PostgresUpgrade"("snapshotId");

-- CreateIndex
CREATE INDEX "PostgresUpgrade_status_idx" ON "PostgresUpgrade"("status");

-- AddForeignKey
ALTER TABLE "PostgresUpgrade" ADD CONSTRAINT "PostgresUpgrade_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PostgresUpgrade" ADD CONSTRAINT "PostgresUpgrade_volumeId_fkey" FOREIGN KEY ("volumeId") REFERENCES "AppVolume"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PostgresUpgrade" ADD CONSTRAINT "PostgresUpgrade_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "VolumeSnapshot"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PostgresUpgrade" ADD CONSTRAINT "PostgresUpgrade_undoOfId_fkey" FOREIGN KEY ("undoOfId") REFERENCES "PostgresUpgrade"("id") ON DELETE SET NULL ON UPDATE CASCADE;

