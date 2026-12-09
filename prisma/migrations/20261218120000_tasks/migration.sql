-- Tasks on the Agent (plan RT-29): one-shot containers for pre-deploy steps and command runs. A run is named by its
-- own ID now, no longer by its Kubernetes Job; runs recorded from Kubernetes Jobs are dropped with their names.
DELETE FROM "AppJobRun";

-- DropIndex
DROP INDEX "AppJobRun_appId_name_key";

-- AlterTable
ALTER TABLE "AppJobRun" DROP COLUMN "name",
ADD COLUMN     "taskId" TEXT;

-- CreateTable
CREATE TABLE "task" (
    "id" TEXT NOT NULL,
    "appId" TEXT,
    "environmentId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "timeoutSeconds" INTEGER NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "address" TEXT,
    "exitCode" INTEGER,
    "error" TEXT,
    "oomKilled" BOOLEAN NOT NULL DEFAULT false,
    "timedOut" BOOLEAN NOT NULL DEFAULT false,
    "cancelled" BOOLEAN NOT NULL DEFAULT false,
    "cancelRequestedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "task_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "task_source_key" ON "task"("source");

-- CreateIndex
CREATE INDEX "task_appId_createdAt_idx" ON "task"("appId", "createdAt");

-- CreateIndex
CREATE INDEX "task_serverId_finishedAt_idx" ON "task"("serverId", "finishedAt");

-- CreateIndex
CREATE INDEX "task_finishedAt_idx" ON "task"("finishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AppJobRun_taskId_key" ON "AppJobRun"("taskId");

-- AddForeignKey
ALTER TABLE "AppJobRun" ADD CONSTRAINT "AppJobRun_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "task"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task" ADD CONSTRAINT "task_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task" ADD CONSTRAINT "task_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

