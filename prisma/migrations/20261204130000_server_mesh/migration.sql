-- The mesh (ADR 0031 plan, 2.8; ADR 0034, "The network"): the Compute's /24 and its hub, each Server's WireGuard
-- key, wg0 address, reachability and endpoints, the path of each pair of Servers, the outside probe's datagrams by
-- nonce and its once-a-minute limit per address, and the address the gateway saw on each session's upgrade.

-- AlterTable
ALTER TABLE "Compute" ADD COLUMN     "meshCidr" TEXT,
ADD COLUMN     "meshHubChangeStartedAt" TIMESTAMP(3),
ADD COLUMN     "meshHubId" TEXT,
ADD COLUMN     "meshNextHubId" TEXT;

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN     "endpoints" JSONB,
ADD COLUMN     "meshAddress" TEXT,
ADD COLUMN     "meshAppliedRevision" TEXT,
ADD COLUMN     "meshReport" JSONB,
ADD COLUMN     "meshReportedAt" TIMESTAMP(3),
ADD COLUMN     "reachability" TEXT,
ADD COLUMN     "reachabilityCheckedAt" TIMESTAMP(3),
ADD COLUMN     "reachabilityMisses" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reachabilityRoundAt" TIMESTAMP(3),
ADD COLUMN     "wgPublicKey" TEXT;

-- AlterTable
ALTER TABLE "AgentSession" ADD COLUMN     "address" TEXT;

-- CreateTable
CREATE TABLE "ComputeMeshPair" (
    "computeId" TEXT NOT NULL,
    "serverAId" TEXT NOT NULL,
    "serverBId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "step" TEXT,
    "target" TEXT,
    "stepStartedAt" TIMESTAMP(3),
    "stepServerId" TEXT,
    "pathSince" TIMESTAMP(3),
    "lanFailedUntil" TIMESTAMP(3),
    "lanFailures" INTEGER NOT NULL DEFAULT 0,
    "lanFailedAddresses" TEXT,
    "directFailedUntil" TIMESTAMP(3),
    "deadSince" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeMeshPair_pkey" PRIMARY KEY ("serverAId","serverBId")
);

-- CreateTable
CREATE TABLE "ServerReachabilityProbe" (
    "nonce" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "answeredAt" TIMESTAMP(3),
    "tcp80" BOOLEAN NOT NULL DEFAULT false,
    "tcp443" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "ServerReachabilityProbe_pkey" PRIMARY KEY ("nonce")
);

-- CreateTable
CREATE TABLE "ServerReachabilityAddress" (
    "address" TEXT NOT NULL,
    "probedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServerReachabilityAddress_pkey" PRIMARY KEY ("address")
);

-- CreateIndex
CREATE INDEX "ComputeMeshPair_computeId_idx" ON "ComputeMeshPair"("computeId");

-- CreateIndex
CREATE INDEX "ServerReachabilityProbe_serverId_sentAt_idx" ON "ServerReachabilityProbe"("serverId", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "Compute_meshCidr_key" ON "Compute"("meshCidr");

-- CreateIndex
CREATE UNIQUE INDEX "Compute_meshHubId_key" ON "Compute"("meshHubId");

-- CreateIndex
CREATE UNIQUE INDEX "Compute_meshNextHubId_key" ON "Compute"("meshNextHubId");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeNode_wgPublicKey_key" ON "ComputeNode"("wgPublicKey");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeNode_computeId_meshAddress_key" ON "ComputeNode"("computeId", "meshAddress");

-- AddForeignKey
ALTER TABLE "Compute" ADD CONSTRAINT "Compute_meshHubId_fkey" FOREIGN KEY ("meshHubId") REFERENCES "ComputeNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Compute" ADD CONSTRAINT "Compute_meshNextHubId_fkey" FOREIGN KEY ("meshNextHubId") REFERENCES "ComputeNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeMeshPair" ADD CONSTRAINT "ComputeMeshPair_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeMeshPair" ADD CONSTRAINT "ComputeMeshPair_serverAId_fkey" FOREIGN KEY ("serverAId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeMeshPair" ADD CONSTRAINT "ComputeMeshPair_serverBId_fkey" FOREIGN KEY ("serverBId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServerReachabilityProbe" ADD CONSTRAINT "ServerReachabilityProbe_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

