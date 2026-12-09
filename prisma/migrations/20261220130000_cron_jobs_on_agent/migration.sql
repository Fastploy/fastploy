-- Cron jobs fire on the Agent (plan RT-31): the Compute no longer applies them, so nothing can refuse one.
ALTER TABLE "AppCronJob" DROP COLUMN "syncError";

-- A scheduled run names the Server that fired it.
ALTER TABLE "AppJobRun" ADD COLUMN "serverId" TEXT;
ALTER TABLE "AppJobRun" ADD CONSTRAINT "AppJobRun_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "AppJobRun_cronJobId_dueAt_idx" ON "AppJobRun"("cronJobId", "dueAt");

ALTER TABLE "task" ADD COLUMN "fenced" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "workload_ownership" ADD COLUMN "movingTo" TEXT;
ALTER TABLE "workload_ownership" ADD COLUMN "since" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
