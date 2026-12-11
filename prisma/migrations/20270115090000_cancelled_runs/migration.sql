-- When someone asked to cancel a run. Its Server's work reads the scheduled runs it has to stop by it.

-- AlterTable
ALTER TABLE "AppJobRun" ADD COLUMN     "cancelRequestedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "AppJobRun_serverId_cancelRequestedAt_idx" ON "AppJobRun"("serverId", "cancelRequestedAt");
