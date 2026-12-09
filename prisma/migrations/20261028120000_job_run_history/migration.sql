-- Runs of Scheduled jobs and commands, kept 7 days with their output, and an Alert when a Scheduled job fails.

-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'SCHEDULED_JOB_FAILED';

-- CreateTable
CREATE TABLE "AppJobRun" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "scheduledJobId" TEXT,
    "scheduledJobName" TEXT,
    "trigger" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "exitCode" INTEGER,
    "failureReason" TEXT,
    "failure" TEXT,
    "dueAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "output" TEXT,
    "outputTruncated" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "AppJobRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AppJobRun_appId_startedAt_idx" ON "AppJobRun"("appId", "startedAt");

-- CreateIndex
CREATE INDEX "AppJobRun_scheduledJobId_startedAt_idx" ON "AppJobRun"("scheduledJobId", "startedAt");

-- CreateIndex
CREATE INDEX "AppJobRun_startedAt_idx" ON "AppJobRun"("startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AppJobRun_appId_name_key" ON "AppJobRun"("appId", "name");

-- AddForeignKey
ALTER TABLE "AppJobRun" ADD CONSTRAINT "AppJobRun_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppJobRun" ADD CONSTRAINT "AppJobRun_scheduledJobId_fkey" FOREIGN KEY ("scheduledJobId") REFERENCES "AppScheduledJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

