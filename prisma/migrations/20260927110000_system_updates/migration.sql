-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'SYSTEM_UPDATE_FAILED';

-- AlterTable
ALTER TABLE "ComputeSecurityPolicy" ADD COLUMN "automaticRestarts" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "automaticSecurityUpdates" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "monthlyUpdates" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "restartDay" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "restartHour" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN "restartNoticeSentFor" TIMESTAMP(3),
ADD COLUMN "timeZone" TEXT NOT NULL DEFAULT 'UTC';

-- CreateTable
CREATE TABLE "SystemUpdateRun" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3),
    "requestedByEmail" TEXT,
    "state" TEXT NOT NULL DEFAULT 'RUNNING',
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SystemUpdateRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SystemUpdateStep" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "drained" BOOLEAN NOT NULL DEFAULT false,
    "bootIdBefore" TEXT,
    "output" TEXT,
    "error" TEXT,
    "phaseStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SystemUpdateStep_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SystemUpdateRun_computeId_state_idx" ON "SystemUpdateRun"("computeId", "state");

-- CreateIndex
CREATE INDEX "SystemUpdateRun_state_idx" ON "SystemUpdateRun"("state");

-- CreateIndex
CREATE UNIQUE INDEX "SystemUpdateRun_computeId_windowStart_key" ON "SystemUpdateRun"("computeId", "windowStart");

-- CreateIndex
CREATE INDEX "SystemUpdateStep_runId_idx" ON "SystemUpdateStep"("runId");

-- CreateIndex
CREATE INDEX "SystemUpdateStep_nodeId_state_idx" ON "SystemUpdateStep"("nodeId", "state");

-- AddForeignKey
ALTER TABLE "SystemUpdateRun" ADD CONSTRAINT "SystemUpdateRun_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SystemUpdateStep" ADD CONSTRAINT "SystemUpdateStep_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SystemUpdateRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SystemUpdateStep" ADD CONSTRAINT "SystemUpdateStep_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
