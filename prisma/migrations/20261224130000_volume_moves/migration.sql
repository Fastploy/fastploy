-- Volume moves between Servers (plan RT-50).
ALTER TABLE "AppVolume" ADD COLUMN "movingSince" TIMESTAMP(3);

ALTER TABLE "VolumeDeletion" ADD COLUMN "notBefore" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "VolumeMove" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "sourceServerId" TEXT NOT NULL,
    "targetServerId" TEXT NOT NULL,
    "phase" TEXT NOT NULL DEFAULT 'STOPPING',
    "error" TEXT,
    "appIds" TEXT[],
    "appsStartedAt" TIMESTAMP(3),
    "copyStartedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VolumeMove_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VolumeMoveCopy" (
    "id" TEXT NOT NULL,
    "moveId" TEXT NOT NULL,
    "volumeId" TEXT NOT NULL,
    "sourceHandle" TEXT NOT NULL,
    "targetHandle" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "sealedForSource" TEXT,
    "sealedForTarget" TEXT,
    "sentManifest" TEXT,
    "receivedManifest" TEXT,
    "error" TEXT,

    CONSTRAINT "VolumeMoveCopy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VolumeMove_phase_idx" ON "VolumeMove"("phase");

-- CreateIndex
CREATE UNIQUE INDEX "VolumeMoveCopy_targetHandle_key" ON "VolumeMoveCopy"("targetHandle");

-- CreateIndex
CREATE INDEX "VolumeMoveCopy_moveId_idx" ON "VolumeMoveCopy"("moveId");

-- CreateIndex
CREATE INDEX "VolumeMoveCopy_volumeId_idx" ON "VolumeMoveCopy"("volumeId");

-- AddForeignKey
ALTER TABLE "VolumeMoveCopy" ADD CONSTRAINT "VolumeMoveCopy_moveId_fkey" FOREIGN KEY ("moveId") REFERENCES "VolumeMove"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VolumeMoveCopy" ADD CONSTRAINT "VolumeMoveCopy_volumeId_fkey" FOREIGN KEY ("volumeId") REFERENCES "AppVolume"("id") ON DELETE CASCADE ON UPDATE CASCADE;
