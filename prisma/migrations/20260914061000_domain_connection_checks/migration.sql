BEGIN;

ALTER TABLE "AppDomain"
    ADD COLUMN "dnsVerified" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "certificateReady" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "deploymentReady" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "proxyDetected" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "CloudflareConnection" (
 "id" TEXT PRIMARY KEY,
 "organizationId" TEXT NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 "zoneId" TEXT NOT NULL,
 "zoneName" TEXT NOT NULL,
 "encryptedToken" TEXT NOT NULL,
 "encryptedAccountKey" TEXT NOT NULL,
 "email" TEXT NOT NULL
);
CREATE UNIQUE INDEX "CloudflareConnection_organizationId_zoneId_key" ON "CloudflareConnection"("organizationId", "zoneId");
CREATE TABLE "DomainDnsAutomation" (
 "domainId" TEXT PRIMARY KEY REFERENCES "AppDomain"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 "connectionId" TEXT NOT NULL REFERENCES "CloudflareConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
 "certificatePem" TEXT,
 "encryptedPrivateKey" TEXT,
 "expiresAt" TIMESTAMP(3)
);
CREATE INDEX "DomainDnsAutomation_connectionId_idx" ON "DomainDnsAutomation"("connectionId");

COMMIT;
