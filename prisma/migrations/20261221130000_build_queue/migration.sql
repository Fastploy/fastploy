-- Builds on the runtime (plan RT-52): each Deployment's own build waits in its Compute's build queue on its row and runs
-- on a Server as build.run work. Builds Kubernetes ran have no Job left to finish them, so their Deployments fail.
-- AlterTable
ALTER TABLE "AppDeployment" ADD COLUMN     "buildAssignedAt" TIMESTAMP(3),
ADD COLUMN     "buildAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "buildCancelRequestedAt" TIMESTAMP(3),
ADD COLUMN     "buildDigest" TEXT,
ADD COLUMN     "buildError" TEXT,
ADD COLUMN     "buildFinishedAt" TIMESTAMP(3),
ADD COLUMN     "buildHandledAt" TIMESTAMP(3),
ADD COLUMN     "buildLogAt" TEXT,
ADD COLUMN     "buildLogDoneAt" TIMESTAMP(3),
ADD COLUMN     "buildMethod" TEXT,
ADD COLUMN     "buildPayload" JSONB,
ADD COLUMN     "buildPlan" TEXT,
ADD COLUMN     "buildQueuedAt" TIMESTAMP(3),
ADD COLUMN     "buildServerId" TEXT,
ADD COLUMN     "buildStartedAt" TIMESTAMP(3),
ADD COLUMN     "buildState" TEXT;

-- CreateIndex
CREATE INDEX "AppDeployment_buildState_idx" ON "AppDeployment"("buildState");

-- CreateIndex
CREATE INDEX "AppDeployment_buildServerId_idx" ON "AppDeployment"("buildServerId");

-- AddForeignKey
ALTER TABLE "AppDeployment" ADD CONSTRAINT "AppDeployment_buildServerId_fkey" FOREIGN KEY ("buildServerId") REFERENCES "ComputeNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;


UPDATE "AppDeployment"
SET "status" = 'ERROR',
    "failedStage" = 'BUILD',
    "errorMessage" = 'The build stopped when Fastploy moved builds onto its runtime. Deploy again to build.'
WHERE "status" IN ('PENDING', 'BUILDING') AND "buildJobName" IS NOT NULL;
