ALTER TABLE "ComputeNode" ADD COLUMN "architecture" TEXT,
    ADD COLUMN "updateProtocolVersion" INTEGER NOT NULL DEFAULT 0;
CREATE TABLE "AgentUpdateTask" (
    "id" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "platformVersion" TEXT NOT NULL,
    "component" TEXT NOT NULL,
    "architecture" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "restartRequestedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AgentUpdateTask_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AgentUpdateTask_nodeId_platformVersion_component_key" ON "AgentUpdateTask"("nodeId", "platformVersion", "component");
CREATE INDEX "AgentUpdateTask_nodeId_status_idx" ON "AgentUpdateTask"("nodeId", "status");
ALTER TABLE "AgentUpdateTask" ADD CONSTRAINT "AgentUpdateTask_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
