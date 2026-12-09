-- AlterTable
ALTER TABLE "Domain" ADD COLUMN     "cloudflareProxied" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "cloudflareZoneId" TEXT,
ADD COLUMN     "cloudflareConnectionId" TEXT;

-- CreateTable
CREATE TABLE "CloudflareConnection" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "accountIds" TEXT[],
    "encryptedAccessToken" TEXT NOT NULL,
    "accessTokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "encryptedRefreshToken" TEXT NOT NULL,
    "scopes" TEXT[],
    "connectedByUserId" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CloudflareConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CloudflareConnectRequest" (
    "id" TEXT NOT NULL,
    "stateDigest" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "encryptedCodeVerifier" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CloudflareConnectRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CloudflareConnection_organizationId_idx" ON "CloudflareConnection"("organizationId");

-- CreateIndex
CREATE INDEX "Domain_cloudflareConnectionId_idx" ON "Domain"("cloudflareConnectionId");

-- CreateIndex
CREATE INDEX "CloudflareConnection_connectedByUserId_idx" ON "CloudflareConnection"("connectedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "CloudflareConnectRequest_stateDigest_key" ON "CloudflareConnectRequest"("stateDigest");

-- CreateIndex
CREATE INDEX "CloudflareConnectRequest_organizationId_idx" ON "CloudflareConnectRequest"("organizationId");

-- CreateIndex
CREATE INDEX "CloudflareConnectRequest_userId_idx" ON "CloudflareConnectRequest"("userId");

-- CreateIndex
CREATE INDEX "CloudflareConnectRequest_expiresAt_idx" ON "CloudflareConnectRequest"("expiresAt");

-- AddForeignKey
ALTER TABLE "CloudflareConnection" ADD CONSTRAINT "CloudflareConnection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CloudflareConnection" ADD CONSTRAINT "CloudflareConnection_connectedByUserId_fkey" FOREIGN KEY ("connectedByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CloudflareConnectRequest" ADD CONSTRAINT "CloudflareConnectRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CloudflareConnectRequest" ADD CONSTRAINT "CloudflareConnectRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Domain" ADD CONSTRAINT "Domain_cloudflareConnectionId_fkey" FOREIGN KEY ("cloudflareConnectionId") REFERENCES "CloudflareConnection"("id") ON DELETE SET NULL ON UPDATE CASCADE;
