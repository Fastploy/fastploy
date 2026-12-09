-- Protocol 1's work items (ADR 0031): each item a generation 2 Server's Agent is sent, found again by its source, with
-- its latest result, and an Alert for a Server whose work Fastploy could not record.

ALTER TYPE "AlertKind" ADD VALUE 'SERVER_WORK_FAILED';

-- CreateTable
CREATE TABLE "AgentWork" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "revision" TEXT,
    "payload" JSONB NOT NULL,
    "deadline" TIMESTAMP(3) NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "output" TEXT,
    "error" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "applyingSince" TIMESTAMP(3),
    "applyingClaim" TEXT,
    "applyAttempts" INTEGER NOT NULL DEFAULT 0,
    "givenUpAt" TIMESTAMP(3),
    "refused" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "AgentWork_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentWork_serverId_kind_source_key" ON "AgentWork"("serverId", "kind", "source");

-- CreateIndex
CREATE INDEX "AgentWork_serverId_finishedAt_idx" ON "AgentWork"("serverId", "finishedAt");

-- CreateIndex
CREATE INDEX "AgentWork_finishedAt_deadline_idx" ON "AgentWork"("finishedAt", "deadline");

-- CreateIndex
CREATE INDEX "AgentWork_applyingSince_idx" ON "AgentWork"("applyingSince");

-- CreateIndex
CREATE INDEX "AgentWork_givenUpAt_idx" ON "AgentWork"("givenUpAt");

-- AddForeignKey
ALTER TABLE "AgentWork" ADD CONSTRAINT "AgentWork_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
