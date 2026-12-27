-- A Volume moves while its Apps run, and may move at a set time (VolumeMove).
ALTER TABLE "VolumeMove" ADD COLUMN "volumeId" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "live" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "startsAt" TIMESTAMP(3),
    ADD COLUMN "copyAttempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "stoppedAt" TIMESTAMP(3),
    ADD COLUMN "phaseStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    DROP COLUMN "copyStartedAt",
    ALTER COLUMN "phase" SET DEFAULT 'COPYING';
UPDATE "VolumeMove" move SET "volumeId" = copy."volumeId", "live" = false, "stoppedAt" = move."createdAt"
FROM "VolumeMoveCopy" copy WHERE copy."moveId" = move."id";
ALTER TABLE "VolumeMove" ALTER COLUMN "volumeId" DROP DEFAULT;
CREATE INDEX "VolumeMove_volumeId_idx" ON "VolumeMove"("volumeId");

ALTER TABLE "VolumeMoveCopy" RENAME COLUMN "sentManifest" TO "sentDigest";
ALTER TABLE "VolumeMoveCopy" RENAME COLUMN "receivedManifest" TO "receivedDigest";
