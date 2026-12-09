-- Continuous control-plane backups (plan RT-60): the cluster the database last ran on, so a restore is detected at
-- startup; the hold that keeps a restored control plane from sending documents before its Agents reported; and each
-- Server's workloads generation, which Agents use to refuse a document older than the one they applied.
CREATE TABLE "control_plane_database" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "systemIdentifier" TEXT NOT NULL,
    "timeline" INTEGER NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "control_plane_database_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Compute" ADD COLUMN "restoreHeldSince" TIMESTAMP(3);

ALTER TABLE "ComputeNode" ADD COLUMN "workloadsGeneration" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "workloadsContent" TEXT;
