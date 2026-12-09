CREATE TABLE "ComputeManagedDomain" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "dnsLabel" TEXT NOT NULL,
    "hostnameSuffix" TEXT NOT NULL,
    "ipv4RecordId" TEXT,
    "targetIpv4" TEXT,
    "dnsStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "certificateStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "encryptedPrivateKey" TEXT,
    "certificatePem" TEXT,
    "certificateExpiresAt" TIMESTAMP(3),
    "certificateFingerprint" TEXT,
    "lastError" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeManagedDomain_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "AppDomain"
    ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'CUSTOM',
    ADD COLUMN "status" TEXT NOT NULL DEFAULT 'PENDING_DEPLOYMENT',
    ADD COLUMN "lastError" TEXT,
    ADD COLUMN "lastVerifiedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "ComputeManagedDomain_computeId_key" ON "ComputeManagedDomain"("computeId");
CREATE UNIQUE INDEX "ComputeManagedDomain_dnsLabel_key" ON "ComputeManagedDomain"("dnsLabel");
CREATE UNIQUE INDEX "ComputeManagedDomain_hostnameSuffix_key" ON "ComputeManagedDomain"("hostnameSuffix");
CREATE INDEX "ComputeManagedDomain_dnsStatus_idx" ON "ComputeManagedDomain"("dnsStatus");
CREATE INDEX "ComputeManagedDomain_certificateStatus_idx" ON "ComputeManagedDomain"("certificateStatus");

ALTER TABLE "ComputeManagedDomain" ADD CONSTRAINT "ComputeManagedDomain_computeId_fkey"
    FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
