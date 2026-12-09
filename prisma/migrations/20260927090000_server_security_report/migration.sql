-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_SECURITY_UPDATES';
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_PORT_EXPOSED';
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_OS_UNSUPPORTED';
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_SECURITY_RISK';

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN "securityCheckRequestedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ServerSecurityReport" (
    "nodeId" TEXT NOT NULL,
    "facts" JSONB NOT NULL,
    "collectedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "securityUpdatesSince" TIMESTAMP(3),

    CONSTRAINT "ServerSecurityReport_pkey" PRIMARY KEY ("nodeId")
);

-- CreateTable
CREATE TABLE "ServerExposureScan" (
    "nodeId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "openTcpPorts" INTEGER[],
    "scannedPorts" INTEGER NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServerExposureScan_pkey" PRIMARY KEY ("nodeId")
);

-- AddForeignKey
ALTER TABLE "ServerSecurityReport" ADD CONSTRAINT "ServerSecurityReport_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServerExposureScan" ADD CONSTRAINT "ServerExposureScan_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
