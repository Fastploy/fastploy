-- The runtime's observed state (ADR 0034, "State in PostgreSQL"; plan RT-11, RT-16): Replicas, App events kept 7
-- days, and where each Server's report.runtime stands.

-- CreateTable
CREATE TABLE "replica" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "deploymentId" TEXT,
    "serverId" TEXT NOT NULL,
    "desiredState" TEXT NOT NULL DEFAULT 'RUN',
    "phase" TEXT NOT NULL DEFAULT 'PENDING',
    "ready" BOOLEAN NOT NULL DEFAULT false,
    "restarts" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "readySince" TIMESTAMP(3),
    "lastExitCode" INTEGER,
    "lastExitSignal" TEXT,
    "lastExitOomKilled" BOOLEAN,
    "lastExitAt" TIMESTAMP(3),
    "lastExitOutput" TEXT,
    "message" TEXT,
    "ports" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "observedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "replica_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_event" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "replicaId" TEXT,
    "serverId" TEXT,
    "reason" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "server_event_cursor" (
    "serverId" TEXT NOT NULL,
    "epoch" TEXT NOT NULL,
    "sequence" BIGINT NOT NULL,
    "digest" TEXT,
    "snapshotWanted" BOOLEAN NOT NULL DEFAULT false,
    "heartbeatAt" TIMESTAMP(3),
    "workloadsRevision" TEXT,
    "runtimeHealthy" BOOLEAN,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "server_event_cursor_pkey" PRIMARY KEY ("serverId")
);

-- CreateIndex
CREATE INDEX "replica_serverId_idx" ON "replica"("serverId");

-- CreateIndex
CREATE INDEX "replica_appId_idx" ON "replica"("appId");

-- CreateIndex
CREATE INDEX "replica_deploymentId_idx" ON "replica"("deploymentId");

-- CreateIndex
CREATE INDEX "app_event_appId_at_idx" ON "app_event"("appId", "at");

-- CreateIndex
CREATE INDEX "app_event_replicaId_at_idx" ON "app_event"("replicaId", "at");

-- CreateIndex
CREATE INDEX "app_event_at_idx" ON "app_event"("at");

-- AddForeignKey
ALTER TABLE "replica" ADD CONSTRAINT "replica_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "replica" ADD CONSTRAINT "replica_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "AppDeployment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "replica" ADD CONSTRAINT "replica_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_event" ADD CONSTRAINT "app_event_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "server_event_cursor" ADD CONSTRAINT "server_event_cursor_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

