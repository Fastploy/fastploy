-- AlterTable
ALTER TABLE "ComputeSecurityPolicy" ADD COLUMN "terminalEnabled" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "ServerTerminalSession" (
    "id" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userEmail" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "endReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "recording" BYTEA,
    "recordingTruncated" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "ServerTerminalSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ServerTerminalSession_nodeId_state_idx" ON "ServerTerminalSession"("nodeId", "state");

-- AddForeignKey
ALTER TABLE "ServerTerminalSession" ADD CONSTRAINT "ServerTerminalSession_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
