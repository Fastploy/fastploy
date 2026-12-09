-- Protocol 1's sessions (ADR 0031): each Agent session a gateway holds, which Server it serves and whether it is
-- still open. A new table only; nothing existing changes.

-- CreateTable
CREATE TABLE "AgentSession" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "gatewayInstance" TEXT NOT NULL,
    "gatewayUrl" TEXT NOT NULL,
    "protocol" INTEGER NOT NULL,
    "capabilities" TEXT[],
    "agentVersion" TEXT NOT NULL,
    "connectedAt" TIMESTAMP(3) NOT NULL,
    "renewedAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),
    "closeReason" TEXT,

    CONSTRAINT "AgentSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentSession_serverId_closedAt_idx" ON "AgentSession"("serverId", "closedAt");

-- CreateIndex
CREATE INDEX "AgentSession_closedAt_renewedAt_idx" ON "AgentSession"("closedAt", "renewedAt");

-- AddForeignKey
ALTER TABLE "AgentSession" ADD CONSTRAINT "AgentSession_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- At most one open session per Server, whichever API instance opened it.
CREATE UNIQUE INDEX "AgentSession_open_serverId_key" ON "AgentSession"("serverId") WHERE "closedAt" IS NULL;

-- A challenge opens one session, of any Server: its random part is spent once, not once per Server as a signed
-- request's nonce is.
CREATE UNIQUE INDEX "AgentRequestNonce_challenge_key" ON "AgentRequestNonce"("nonce") WHERE "nonce" LIKE 'challenge:%';
