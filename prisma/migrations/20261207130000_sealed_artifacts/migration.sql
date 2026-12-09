-- Sealed artifacts (ADR 0034, "Sealed artifacts"; plan RT-17): each Deployment's variables, file mounts and registry
-- credential sealed to a Server's key, kept as sent and fetched by the Agent by hash.

-- CreateTable
CREATE TABLE "sealed_artifact" (
    "hash" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "sealed" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sealed_artifact_pkey" PRIMARY KEY ("hash")
);

-- CreateIndex
CREATE INDEX "sealed_artifact_serverId_idx" ON "sealed_artifact"("serverId");

-- CreateIndex
CREATE UNIQUE INDEX "sealed_artifact_deploymentId_serverId_key" ON "sealed_artifact"("deploymentId", "serverId");

-- AddForeignKey
ALTER TABLE "sealed_artifact" ADD CONSTRAINT "sealed_artifact_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sealed_artifact" ADD CONSTRAINT "sealed_artifact_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "AppDeployment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
