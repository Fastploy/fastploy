-- Who gets into the Servers: SSH key removals that the Server Agent carries out, an Alert for sign-ins, and the
-- Security activity history of each Compute.

-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_SIGN_IN';

-- CreateTable
CREATE TABLE "SshKeyRemoval" (
    "id" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "removed" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "requestedByEmail" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SshKeyRemoval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SecurityActivity" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "nodeId" TEXT,
    "serverName" TEXT,
    "appId" TEXT,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT,
    "actorName" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "dedupeKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SecurityActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SshKeyRemoval_nodeId_state_idx" ON "SshKeyRemoval"("nodeId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "SecurityActivity_dedupeKey_key" ON "SecurityActivity"("dedupeKey");

-- CreateIndex
CREATE INDEX "SecurityActivity_computeId_createdAt_idx" ON "SecurityActivity"("computeId", "createdAt");

-- CreateIndex
CREATE INDEX "SecurityActivity_createdAt_idx" ON "SecurityActivity"("createdAt");

-- AddForeignKey
ALTER TABLE "SshKeyRemoval" ADD CONSTRAINT "SshKeyRemoval_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SecurityActivity" ADD CONSTRAINT "SecurityActivity_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
