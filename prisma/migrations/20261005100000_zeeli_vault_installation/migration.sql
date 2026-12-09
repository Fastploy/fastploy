-- Zeeli Vault installed once per Organization, like a GitHub App (ADR 0020).
ALTER TABLE "ZeeliVaultLink" ADD COLUMN "viaInstallation" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "ZeeliVaultInstallation" (
    "organizationId" TEXT NOT NULL,
    "vaultInstallationId" TEXT NOT NULL,
    "vaultOrganizationId" TEXT NOT NULL,
    "vaultOrganizationName" TEXT NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ZeeliVaultInstallation_pkey" PRIMARY KEY ("organizationId")
);

CREATE TABLE "ZeeliVaultInstallRequest" (
    "id" TEXT NOT NULL,
    "stateDigest" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ZeeliVaultInstallRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ZeeliVaultInstallation_vaultInstallationId_key" ON "ZeeliVaultInstallation"("vaultInstallationId");
CREATE INDEX "ZeeliVaultInstallation_createdByUserId_idx" ON "ZeeliVaultInstallation"("createdByUserId");
CREATE UNIQUE INDEX "ZeeliVaultInstallRequest_stateDigest_key" ON "ZeeliVaultInstallRequest"("stateDigest");
CREATE INDEX "ZeeliVaultInstallRequest_organizationId_idx" ON "ZeeliVaultInstallRequest"("organizationId");
CREATE INDEX "ZeeliVaultInstallRequest_userId_idx" ON "ZeeliVaultInstallRequest"("userId");
CREATE INDEX "ZeeliVaultInstallRequest_expiresAt_idx" ON "ZeeliVaultInstallRequest"("expiresAt");

ALTER TABLE "ZeeliVaultInstallation" ADD CONSTRAINT "ZeeliVaultInstallation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ZeeliVaultInstallation" ADD CONSTRAINT "ZeeliVaultInstallation_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ZeeliVaultInstallRequest" ADD CONSTRAINT "ZeeliVaultInstallRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ZeeliVaultInstallRequest" ADD CONSTRAINT "ZeeliVaultInstallRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
