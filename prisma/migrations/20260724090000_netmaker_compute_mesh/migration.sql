CREATE TABLE "ComputeMesh" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "networkName" TEXT NOT NULL,
    "ipv4Cidr" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PROVISIONING',
    "lastError" TEXT,
    "provisionedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeMesh_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "ComputeRegistrationToken"
    ADD COLUMN "encryptedNetmakerEnrollmentKeyId" TEXT,
    ADD COLUMN "encryptedNetmakerEnrollmentToken" TEXT,
    ADD COLUMN "netmakerEnrollmentIssuedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "ComputeMesh_computeId_key" ON "ComputeMesh"("computeId");
CREATE UNIQUE INDEX "ComputeMesh_networkName_key" ON "ComputeMesh"("networkName");
CREATE UNIQUE INDEX "ComputeMesh_ipv4Cidr_key" ON "ComputeMesh"("ipv4Cidr");
CREATE INDEX "ComputeMesh_status_idx" ON "ComputeMesh"("status");

ALTER TABLE "ComputeMesh" ADD CONSTRAINT "ComputeMesh_computeId_fkey"
    FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
