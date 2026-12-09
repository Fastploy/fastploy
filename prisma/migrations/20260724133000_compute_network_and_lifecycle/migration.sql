ALTER TABLE "Compute"
    ADD COLUMN "networkMode" TEXT NOT NULL DEFAULT 'MANAGED',
    ADD COLUMN "privateNetworkCidr" TEXT;

CREATE TABLE "ComputeNode" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "privateIp" TEXT NOT NULL,
    "networkInterface" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ENROLLING',
    "agentCredentialHash" TEXT NOT NULL,
    "agentVersion" TEXT,
    "lastSeenAt" TIMESTAMP(3),
    "installedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ComputeNode_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ComputeNodeCleanupTask" (
    "id" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'UNINSTALL',
    "eraseData" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseExpiresAt" TIMESTAMP(3),
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ComputeNodeCleanupTask_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ComputeDecommission" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "eraseData" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ComputeDecommission_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ComputeNode_agentCredentialHash_key" ON "ComputeNode"("agentCredentialHash");
CREATE UNIQUE INDEX "ComputeNode_computeId_name_key" ON "ComputeNode"("computeId", "name");
CREATE UNIQUE INDEX "ComputeNode_computeId_privateIp_key" ON "ComputeNode"("computeId", "privateIp");
CREATE INDEX "ComputeNode_computeId_status_idx" ON "ComputeNode"("computeId", "status");
CREATE UNIQUE INDEX "ComputeNodeCleanupTask_nodeId_key" ON "ComputeNodeCleanupTask"("nodeId");
CREATE INDEX "ComputeNodeCleanupTask_status_leaseExpiresAt_idx" ON "ComputeNodeCleanupTask"("status", "leaseExpiresAt");
CREATE UNIQUE INDEX "ComputeDecommission_computeId_key" ON "ComputeDecommission"("computeId");
CREATE INDEX "ComputeDecommission_status_idx" ON "ComputeDecommission"("status");

ALTER TABLE "ComputeNode" ADD CONSTRAINT "ComputeNode_computeId_fkey"
    FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ComputeNodeCleanupTask" ADD CONSTRAINT "ComputeNodeCleanupTask_nodeId_fkey"
    FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ComputeDecommission" ADD CONSTRAINT "ComputeDecommission_computeId_fkey"
    FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
