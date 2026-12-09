-- Rollouts on the runtime (ADR 0034, "State in PostgreSQL"; plan RT-28): how each rollout of a Deployment rolls and how
-- far it got, and the Replica columns a rollout, a move and a priority stop keep.


-- AlterTable
ALTER TABLE "replica" ADD COLUMN     "drainingAt" TIMESTAMP(3),
ADD COLUMN     "replacesId" TEXT,
ADD COLUMN     "rolloutId" TEXT,
ADD COLUMN     "yieldedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "rollout" (
    "id" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "replicas" INTEGER NOT NULL,
    "drainSeconds" INTEGER NOT NULL,
    "minReadySeconds" INTEGER NOT NULL,
    "progressDeadlineSeconds" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acceptedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "rollout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "rollout_appId_endedAt_idx" ON "rollout"("appId", "endedAt");

-- CreateIndex
CREATE INDEX "rollout_endedAt_idx" ON "rollout"("endedAt");

-- CreateIndex
CREATE INDEX "rollout_deploymentId_idx" ON "rollout"("deploymentId");

-- CreateIndex
CREATE INDEX "replica_replacesId_idx" ON "replica"("replacesId");

-- CreateIndex
CREATE INDEX "replica_rolloutId_idx" ON "replica"("rolloutId");

-- AddForeignKey
ALTER TABLE "replica" ADD CONSTRAINT "replica_rolloutId_fkey" FOREIGN KEY ("rolloutId") REFERENCES "rollout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rollout" ADD CONSTRAINT "rollout_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "AppDeployment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rollout" ADD CONSTRAINT "rollout_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

