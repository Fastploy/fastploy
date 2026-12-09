-- Databases and volume Apps after a Server loss (plan RT-58): a recovery restores an App's Volumes on another Server of
-- its Compute, and the copies left on the lost Server are kept apart until they are returned, downloaded and deleted.


-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN     "lossConfirmedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "RestoreRun" ADD COLUMN     "recoveryId" TEXT,
ADD COLUMN     "targetServerId" TEXT;

-- CreateTable
CREATE TABLE "ServerLossRecovery" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "appIds" TEXT[],
    "lostServerId" TEXT NOT NULL,
    "lostServerName" TEXT NOT NULL,
    "targetServerId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "phase" TEXT NOT NULL DEFAULT 'RESTORING',
    "error" TEXT,
    "lostAt" TIMESTAMP(3) NOT NULL,
    "dataUpTo" TIMESTAMP(3),
    "lastCommitAt" TIMESTAMP(3),
    "databaseArtifactId" TEXT,
    "databaseRestoreId" TEXT,
    "requestedById" TEXT,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServerLossRecovery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReturnedVolume" (
    "handle" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "recoveryId" TEXT,
    "appId" TEXT,
    "appName" TEXT NOT NULL,
    "volumeId" TEXT,
    "mountPath" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "returnedAt" TIMESTAMP(3),
    "sha256" TEXT,
    "expiresAt" TIMESTAMP(3),

    CONSTRAINT "ReturnedVolume_pkey" PRIMARY KEY ("handle")
);

-- CreateIndex
CREATE INDEX "ServerLossRecovery_phase_idx" ON "ServerLossRecovery"("phase");

-- CreateIndex
CREATE INDEX "ServerLossRecovery_appId_idx" ON "ServerLossRecovery"("appId");

-- CreateIndex
CREATE INDEX "ServerLossRecovery_lostServerId_idx" ON "ServerLossRecovery"("lostServerId");

-- CreateIndex
CREATE INDEX "ReturnedVolume_serverId_idx" ON "ReturnedVolume"("serverId");

-- CreateIndex
CREATE INDEX "ReturnedVolume_appId_idx" ON "ReturnedVolume"("appId");

-- CreateIndex
CREATE INDEX "RestoreRun_recoveryId_idx" ON "RestoreRun"("recoveryId");

-- AddForeignKey
ALTER TABLE "ServerLossRecovery" ADD CONSTRAINT "ServerLossRecovery_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnedVolume" ADD CONSTRAINT "ReturnedVolume_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnedVolume" ADD CONSTRAINT "ReturnedVolume_recoveryId_fkey" FOREIGN KEY ("recoveryId") REFERENCES "ServerLossRecovery"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_recoveryId_fkey" FOREIGN KEY ("recoveryId") REFERENCES "ServerLossRecovery"("id") ON DELETE CASCADE ON UPDATE CASCADE;

