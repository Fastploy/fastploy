CREATE TABLE "maintenance_release" (
    "id" TEXT NOT NULL,
    "component" TEXT NOT NULL,
    "targetVersion" TEXT NOT NULL,
    "urgency" TEXT NOT NULL DEFAULT 'ROUTINE',
    "state" TEXT NOT NULL DEFAULT 'DRAFT',
    "maxParallel" INTEGER NOT NULL DEFAULT 1,
    "reason" TEXT,
    "createdByUserId" TEXT,
    "createdByEmail" TEXT,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "maintenance_release_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "maintenance_release_component_check" CHECK ("component" IN ('K3S', 'LONGHORN')),
    CONSTRAINT "maintenance_release_urgency_check" CHECK ("urgency" IN ('ROUTINE', 'SECURITY', 'CRITICAL')),
    CONSTRAINT "maintenance_release_state_check" CHECK ("state" IN ('DRAFT', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED')),
    CONSTRAINT "maintenance_release_max_parallel_check" CHECK ("maxParallel" BETWEEN 1 AND 25)
);

CREATE TABLE "maintenance_run" (
    "id" TEXT NOT NULL,
    "releaseId" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'QUEUED',
    "sourceVersion" TEXT,
    "backupReference" TEXT,
    "preflight" JSONB,
    "lastError" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "retryAt" TIMESTAMP(3),
    "leaseOwner" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "maintenance_run_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "maintenance_run_state_check" CHECK ("state" IN ('QUEUED', 'PREFLIGHT', 'BACKUP', 'UPGRADING', 'VERIFYING', 'WAITING_AGENT', 'PAUSED', 'COMPLETED', 'FAILED')),
    CONSTRAINT "maintenance_run_attempts_check" CHECK ("attempts" >= 0)
);

CREATE INDEX "maintenance_release_state_createdAt_idx" ON "maintenance_release"("state", "createdAt");
CREATE INDEX "maintenance_release_component_targetVersion_idx" ON "maintenance_release"("component", "targetVersion");
CREATE UNIQUE INDEX "maintenance_run_releaseId_computeId_key" ON "maintenance_run"("releaseId", "computeId");
CREATE INDEX "maintenance_run_state_retryAt_leaseExpiresAt_idx" ON "maintenance_run"("state", "retryAt", "leaseExpiresAt");
CREATE INDEX "maintenance_run_computeId_state_idx" ON "maintenance_run"("computeId", "state");

ALTER TABLE "maintenance_run" ADD CONSTRAINT "maintenance_run_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "maintenance_release"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "maintenance_run" ADD CONSTRAINT "maintenance_run_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
