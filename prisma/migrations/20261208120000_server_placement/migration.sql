-- Placement (ADR 0034, "The worker schedules and orchestrates"; plan RT-26): a Server's roles move from Kubernetes
-- node labels to the row, with whether it takes new Replicas and the CPU and memory its hello reports.

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN "roles" TEXT[] DEFAULT ARRAY['general']::TEXT[],
ADD COLUMN "schedulable" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "cpuMillis" INTEGER,
ADD COLUMN "memoryBytes" BIGINT;
