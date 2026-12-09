-- Fastploy OS updates of the runtime through the Server bundle, one drained Server at a time (plan RT-59). Agent
-- update tasks lose the Compute Agent's states, which nothing sets any more.
DELETE FROM "AgentUpdateTask" WHERE "status"::text IN ('STAGED', 'ACTIVATE_PENDING', 'ACTIVATED', 'ROLLBACK_PENDING');

-- CreateEnum
CREATE TYPE "MaintenanceRunState" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "MaintenanceStepState" AS ENUM ('PENDING', 'DRAINING', 'UPDATING', 'DONE', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "MaintenanceComponent" AS ENUM ('AGENT', 'RUNTIME', 'PROXY');

-- AlterEnum
BEGIN;
CREATE TYPE "AgentUpdateStatus_new" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'ROLLED_BACK');
ALTER TABLE "AgentUpdateTask" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "AgentUpdateTask" ALTER COLUMN "status" TYPE "AgentUpdateStatus_new" USING ("status"::text::"AgentUpdateStatus_new");
ALTER TYPE "AgentUpdateStatus" RENAME TO "AgentUpdateStatus_old";
ALTER TYPE "AgentUpdateStatus_new" RENAME TO "AgentUpdateStatus";
DROP TYPE "AgentUpdateStatus_old";
ALTER TABLE "AgentUpdateTask" ALTER COLUMN "status" SET DEFAULT 'PENDING';
COMMIT;

-- AlterTable
ALTER TABLE "AgentUpdateTask" DROP COLUMN "restartRequestedAt";

-- CreateTable
CREATE TABLE "MaintenanceRun" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "platformVersion" TEXT NOT NULL,
    "bundleVersion" TEXT NOT NULL,
    "canary" BOOLEAN NOT NULL DEFAULT false,
    "state" "MaintenanceRunState" NOT NULL DEFAULT 'RUNNING',
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "MaintenanceRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MaintenanceStep" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "state" "MaintenanceStepState" NOT NULL DEFAULT 'PENDING',
    "component" "MaintenanceComponent",
    "drained" BOOLEAN NOT NULL DEFAULT false,
    "phaseStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "error" TEXT,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "MaintenanceStep_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MaintenanceRun_state_idx" ON "MaintenanceRun"("state");

-- CreateIndex
CREATE UNIQUE INDEX "MaintenanceRun_computeId_bundleVersion_key" ON "MaintenanceRun"("computeId", "bundleVersion");

-- CreateIndex
CREATE INDEX "MaintenanceStep_runId_idx" ON "MaintenanceStep"("runId");

-- CreateIndex
CREATE INDEX "MaintenanceStep_nodeId_state_idx" ON "MaintenanceStep"("nodeId", "state");

-- AddForeignKey
ALTER TABLE "MaintenanceRun" ADD CONSTRAINT "MaintenanceRun_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceStep" ADD CONSTRAINT "MaintenanceStep_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MaintenanceRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceStep" ADD CONSTRAINT "MaintenanceStep_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- AlterTable
ALTER TABLE "SystemUpdateStep" ADD COLUMN     "runtimeCheckError" TEXT,
ADD COLUMN     "runtimeCheckedAt" TIMESTAMP(3);
