-- The proxy on every Server and the control plane's certificates (ADR 0034, "The proxy", decision 3; plan RT-34,
-- RT-35): what each Server's proxy applied, the Replica's address the proxy reaches, the certificates and the ACME
-- account they are ordered with.

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN "proxyAppliedRevision" TEXT,
ADD COLUMN "proxyCertificates" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "replica" ADD COLUMN "address" TEXT;

-- CreateTable
CREATE TABLE "certificate" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "delegationId" TEXT NOT NULL,
    "names" TEXT[],
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "chain" TEXT,
    "fingerprint" TEXT,
    "encryptedKey" TEXT,
    "notAfter" TIMESTAMP(3),
    "renewAt" TIMESTAMP(3),
    "issuedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "failedAt" TIMESTAMP(3),
    "failures" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "certificate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acme_account" (
    "directoryUrl" TEXT NOT NULL,
    "encryptedKey" TEXT NOT NULL,
    "accountUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "acme_account_pkey" PRIMARY KEY ("directoryUrl")
);

-- CreateIndex
CREATE INDEX "certificate_delegationId_idx" ON "certificate"("delegationId");

-- CreateIndex
CREATE INDEX "certificate_nextAttemptAt_idx" ON "certificate"("nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "certificate_computeId_names_key" ON "certificate"("computeId", "names");

-- AddForeignKey
ALTER TABLE "certificate" ADD CONSTRAINT "certificate_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "certificate" ADD CONSTRAINT "certificate_delegationId_fkey" FOREIGN KEY ("delegationId") REFERENCES "AcmeDelegation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
