-- Deployments read Zeeli Vault values. Apps choose which keys they receive; Deployments record the Vault version
-- and a keyed hash of what they delivered; change polling keeps each App's hash of the current values.

-- AlterTable
ALTER TABLE "App" ADD COLUMN "vaultSelection" TEXT NOT NULL DEFAULT 'ALL',
ADD COLUMN "vaultKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "vaultDigest" TEXT,
ADD COLUMN "vaultDigestVersion" INTEGER;

-- AlterTable
ALTER TABLE "AppDeployment" ADD COLUMN "vaultVersion" INTEGER,
ADD COLUMN "vaultEnvironmentId" TEXT,
ADD COLUMN "vaultProjectName" TEXT,
ADD COLUMN "vaultEnvironmentName" TEXT,
ADD COLUMN "vaultDigest" TEXT;

-- AlterTable
ALTER TABLE "ZeeliVaultLink" ADD COLUMN "disconnectedAt" TIMESTAMP(3);
