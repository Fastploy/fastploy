DROP INDEX "AppDomain_hostname_key";
CREATE UNIQUE INDEX "AppDomain_appId_hostname_key" ON "AppDomain"("appId", "hostname");
CREATE TABLE "CustomDomainClaim" (
    "hostname" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CustomDomainClaim_pkey" PRIMARY KEY ("hostname"),
    CONSTRAINT "CustomDomainClaim_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "CustomDomainClaim_appId_idx" ON "CustomDomainClaim"("appId");
