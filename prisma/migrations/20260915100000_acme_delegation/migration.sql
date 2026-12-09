-- Server public addresses: every ingress Server answers web traffic, so DNS lists all of them.
ALTER TABLE "ComputeNode" ADD COLUMN "publicIpv4" TEXT;

-- ACME challenge delegation: one label per Domain, plus one per Compute for built-in hostnames.
CREATE TABLE "AcmeDelegation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "domainId" TEXT,
    "computeId" TEXT,
    "label" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "encryptedKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AcmeDelegation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AcmeDelegation_domainId_key" ON "AcmeDelegation"("domainId");
CREATE UNIQUE INDEX "AcmeDelegation_computeId_key" ON "AcmeDelegation"("computeId");
CREATE UNIQUE INDEX "AcmeDelegation_label_key" ON "AcmeDelegation"("label");
CREATE UNIQUE INDEX "AcmeDelegation_username_key" ON "AcmeDelegation"("username");
CREATE INDEX "AcmeDelegation_organizationId_idx" ON "AcmeDelegation"("organizationId");

ALTER TABLE "AcmeDelegation" ADD CONSTRAINT "AcmeDelegation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AcmeDelegation" ADD CONSTRAINT "AcmeDelegation_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "Domain"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AcmeDelegation" ADD CONSTRAINT "AcmeDelegation_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
