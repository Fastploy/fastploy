-- Organizations verify a Domain once; Routes send hostnames and path prefixes to App ports. Every
-- certificate is issued on the Compute over HTTP-01, so the per-Compute wildcard, the Cloudflare API
-- token connection and the per-hostname claims are gone.
DROP TABLE "DomainDnsAutomation";
DROP TABLE "CloudflareConnection";
DROP TABLE "CustomDomainClaim";
DROP TABLE "ComputeManagedDomain";
DROP TABLE "AppDomain";

CREATE TABLE "Domain" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "statusMessage" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Domain_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Domain_status_check" CHECK ("status" IN ('PENDING', 'VERIFIED'))
);

CREATE TABLE "Route" (
    "id" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "pathPrefix" TEXT NOT NULL DEFAULT '/',
    "port" INTEGER NOT NULL,
    "appId" TEXT NOT NULL,
    "domainId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "statusMessage" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Route_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Route_status_check" CHECK ("status" IN ('PENDING_VERIFICATION', 'PENDING_DNS', 'ISSUING_CERTIFICATE', 'WAITING_FOR_DEPLOYMENT', 'ACTIVE', 'ERROR')),
    CONSTRAINT "Route_pathPrefix_check" CHECK ("pathPrefix" LIKE '/%')
);

CREATE UNIQUE INDEX "Domain_organizationId_name_key" ON "Domain"("organizationId", "name");
-- Several organizations may try to add a domain, but only one can prove it.
CREATE UNIQUE INDEX "Domain_verified_name_key" ON "Domain"("name") WHERE "status" = 'VERIFIED';
CREATE INDEX "Domain_status_lastCheckedAt_idx" ON "Domain"("status", "lastCheckedAt");
CREATE UNIQUE INDEX "Route_hostname_pathPrefix_key" ON "Route"("hostname", "pathPrefix");
CREATE INDEX "Route_appId_idx" ON "Route"("appId");
CREATE INDEX "Route_domainId_idx" ON "Route"("domainId");
CREATE INDEX "Route_status_lastCheckedAt_idx" ON "Route"("status", "lastCheckedAt");

ALTER TABLE "Domain" ADD CONSTRAINT "Domain_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Route" ADD CONSTRAINT "Route_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Route" ADD CONSTRAINT "Route_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "Domain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
