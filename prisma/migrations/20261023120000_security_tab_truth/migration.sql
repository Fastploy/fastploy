-- The Security tab shows the real state: temporary firewall rules, and ports a firewall in front of the
-- Server blocks, such as the hosting provider's.

-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_PORT_BLOCKED';

-- AlterTable
ALTER TABLE "ComputeFirewallRule" ADD COLUMN "expiresAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ServerExposureScan" ADD COLUMN "blockedTcpPorts" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
