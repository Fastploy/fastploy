-- The container network (ADR 0034, "The network"; plan RT-21): each Server's /23 of 10.42.0.0/16, given at
-- enrollment. Servers enrolled before take theirs in the order they enrolled.

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN "containerSubnet" TEXT;

UPDATE "ComputeNode" AS node
SET "containerSubnet" = '10.42.' || (2 * (numbered.position - 1)) || '.0/23'
FROM (
    SELECT id, row_number() OVER (PARTITION BY "computeId" ORDER BY "createdAt", id) AS position
    FROM "ComputeNode"
    WHERE generation = 2 AND "meshAddress" IS NOT NULL
) AS numbered
WHERE node.id = numbered.id AND numbered.position <= 128;

-- CreateIndex
CREATE UNIQUE INDEX "ComputeNode_computeId_containerSubnet_key" ON "ComputeNode"("computeId", "containerSubnet");
