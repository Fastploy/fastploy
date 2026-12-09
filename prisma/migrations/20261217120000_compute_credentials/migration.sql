-- Credentials per Compute prefix and metering (plan RT-47, from #393's CR1 and MT1). Each consumer of a Compute's
-- object storage, its registry and each database's WAL stream, gets a credential for its own prefix, sealed to the
-- Server that uses it and renewed before it expires; each prefix is listed daily.

-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'COMPUTE_CREDENTIALS_EXPIRING';

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN     "storageAppliedRevision" TEXT;

-- AlterTable
ALTER TABLE "ObjectStorageConnection" ADD COLUMN     "roleArn" TEXT;

-- CreateTable
CREATE TABLE "ComputeCredential" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "consumer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "appId" TEXT,
    "prefix" TEXT NOT NULL,
    "scoping" TEXT NOT NULL,
    "storageRevision" TEXT,
    "encryptedCredential" TEXT,
    "mintedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "heldExpiresAt" TIMESTAMP(3),
    "error" TEXT,
    "failedAt" TIMESTAMP(3),

    CONSTRAINT "ComputeCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComputeStorageUsage" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "consumer" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "storageConnectionId" TEXT,
    "bytes" BIGINT NOT NULL,
    "objects" INTEGER NOT NULL,
    "measuredAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeStorageUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ComputeCredential_serverId_idx" ON "ComputeCredential"("serverId");

-- CreateIndex
CREATE INDEX "ComputeCredential_expiresAt_idx" ON "ComputeCredential"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeCredential_computeId_consumer_subject_key" ON "ComputeCredential"("computeId", "consumer", "subject");

-- CreateIndex
CREATE INDEX "ComputeStorageUsage_day_idx" ON "ComputeStorageUsage"("day");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeStorageUsage_computeId_day_prefix_key" ON "ComputeStorageUsage"("computeId", "day", "prefix");

-- AddForeignKey
ALTER TABLE "ComputeCredential" ADD CONSTRAINT "ComputeCredential_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeCredential" ADD CONSTRAINT "ComputeCredential_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeStorageUsage" ADD CONSTRAINT "ComputeStorageUsage_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
