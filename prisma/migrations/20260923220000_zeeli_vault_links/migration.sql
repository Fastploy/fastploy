-- An Environment can link to one Zeeli Vault environment. Vault stays the only copy of the secrets: these
-- tables hold the link's identity, what Fastploy last saw, and single-use connection requests.

-- CreateTable
CREATE TABLE "ZeeliVaultLink" (
    "environmentId" TEXT NOT NULL,
    "vaultLinkId" TEXT NOT NULL,
    "vaultOrganizationId" TEXT NOT NULL,
    "vaultOrganizationName" TEXT NOT NULL,
    "vaultProjectId" TEXT NOT NULL,
    "vaultProjectName" TEXT NOT NULL,
    "vaultEnvironmentId" TEXT NOT NULL,
    "vaultEnvironmentName" TEXT NOT NULL,
    "autoDeploy" BOOLEAN NOT NULL DEFAULT false,
    "latestVersion" INTEGER,
    "lastCheckedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ZeeliVaultLink_pkey" PRIMARY KEY ("environmentId")
);

-- CreateTable
CREATE TABLE "ZeeliVaultLinkRequest" (
    "id" TEXT NOT NULL,
    "stateDigest" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ZeeliVaultLinkRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ZeeliVaultLink_vaultLinkId_key" ON "ZeeliVaultLink"("vaultLinkId");

-- CreateIndex
CREATE INDEX "ZeeliVaultLink_createdByUserId_idx" ON "ZeeliVaultLink"("createdByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "ZeeliVaultLinkRequest_stateDigest_key" ON "ZeeliVaultLinkRequest"("stateDigest");

-- CreateIndex
CREATE INDEX "ZeeliVaultLinkRequest_environmentId_idx" ON "ZeeliVaultLinkRequest"("environmentId");

-- CreateIndex
CREATE INDEX "ZeeliVaultLinkRequest_userId_idx" ON "ZeeliVaultLinkRequest"("userId");

-- CreateIndex
CREATE INDEX "ZeeliVaultLinkRequest_expiresAt_idx" ON "ZeeliVaultLinkRequest"("expiresAt");

-- AddForeignKey
ALTER TABLE "ZeeliVaultLink" ADD CONSTRAINT "ZeeliVaultLink_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ZeeliVaultLink" ADD CONSTRAINT "ZeeliVaultLink_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ZeeliVaultLinkRequest" ADD CONSTRAINT "ZeeliVaultLinkRequest_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ZeeliVaultLinkRequest" ADD CONSTRAINT "ZeeliVaultLinkRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
