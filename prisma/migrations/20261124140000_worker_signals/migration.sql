-- CreateTable
CREATE TABLE "ComputeWatchState" (
    "computeId" TEXT NOT NULL,
    "watching" BOOLEAN NOT NULL DEFAULT false,
    "reachable" BOOLEAN NOT NULL DEFAULT true,
    "probeFailures" INTEGER NOT NULL DEFAULT 0,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComputeWatchState_pkey" PRIMARY KEY ("computeId")
);

-- CreateTable
CREATE TABLE "WorkerHeartbeat" (
    "id" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "beatAt" TIMESTAMP(3) NOT NULL,
    "version" TEXT NOT NULL,
    "schedules" JSONB NOT NULL,
    "listenReconnects" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "WorkerHeartbeat_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "ComputeWatchState" ADD CONSTRAINT "ComputeWatchState_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
