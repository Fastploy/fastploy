-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN "securityAppliedAt" TIMESTAMP(3),
ADD COLUMN "securityAppliedRevision" TEXT,
ADD COLUMN "securityApplyError" TEXT,
ADD COLUMN "sshPasswordKept" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ComputeSecurityPolicy" (
    "computeId" TEXT NOT NULL,
    "lockdown" TEXT NOT NULL DEFAULT 'STANDARD',
    "reappliedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeSecurityPolicy_pkey" PRIMARY KEY ("computeId")
);

-- CreateTable
CREATE TABLE "ComputeFirewallRule" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "nodeId" TEXT,
    "protocol" TEXT NOT NULL,
    "portStart" INTEGER NOT NULL,
    "portEnd" INTEGER NOT NULL,
    "source" TEXT,
    "description" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComputeFirewallRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ComputeFirewallRule_computeId_idx" ON "ComputeFirewallRule"("computeId");

-- AddForeignKey
ALTER TABLE "ComputeSecurityPolicy" ADD CONSTRAINT "ComputeSecurityPolicy_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeFirewallRule" ADD CONSTRAINT "ComputeFirewallRule_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeFirewallRule" ADD CONSTRAINT "ComputeFirewallRule_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
