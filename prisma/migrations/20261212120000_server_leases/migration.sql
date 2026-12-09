-- Server leases with a mesh failsafe (plan RT-30): each Server's lease, renewed with the database's clock by the
-- answer to every heartbeat, and the ownership epoch of every fenceable workload.
CREATE TABLE "server_lease" (
    "serverId" TEXT NOT NULL,
    "renewedAt" TIMESTAMP(3) NOT NULL,
    "watchingSince" TIMESTAMP(3) NOT NULL,
    "contacts" JSONB NOT NULL,
    "epochs" JSONB NOT NULL,

    CONSTRAINT "server_lease_pkey" PRIMARY KEY ("serverId")
);

ALTER TABLE "ComputeNode" ADD COLUMN "netTakeover" TEXT[] DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "workload_ownership" (
    "workload" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "epoch" INTEGER NOT NULL,
    "movedFrom" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workload_ownership_pkey" PRIMARY KEY ("workload")
);

CREATE INDEX "workload_ownership_serverId_idx" ON "workload_ownership"("serverId");

ALTER TABLE "server_lease" ADD CONSTRAINT "server_lease_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "workload_ownership" ADD CONSTRAINT "workload_ownership_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
