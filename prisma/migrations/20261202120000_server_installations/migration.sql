-- A generation 2 Server's installation (ADR 0031 plan, 2.6): one per setup code, with each install step's latest state
-- (the preflight's carries its fsync measurement in its detail). The preflight reports before the Server exists, so
-- these belong to the installation, which the Server it enrolls is linked to by "ComputeNode"."enrollmentTokenId".

-- CreateTable
CREATE TABLE "ServerInstallation" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServerInstallation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServerInstallStep" (
    "setupCodeId" TEXT NOT NULL,
    "step" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "detail" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServerInstallStep_pkey" PRIMARY KEY ("setupCodeId","step")
);

-- CreateIndex
CREATE INDEX "ServerInstallation_computeId_createdAt_idx" ON "ServerInstallation"("computeId", "createdAt");

-- AddForeignKey
ALTER TABLE "ServerInstallation" ADD CONSTRAINT "ServerInstallation_id_fkey" FOREIGN KEY ("id") REFERENCES "ComputeRegistrationToken"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServerInstallation" ADD CONSTRAINT "ServerInstallation_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServerInstallStep" ADD CONSTRAINT "ServerInstallStep_setupCodeId_fkey" FOREIGN KEY ("setupCodeId") REFERENCES "ServerInstallation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

