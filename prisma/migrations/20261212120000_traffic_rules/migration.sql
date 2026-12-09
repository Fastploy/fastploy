-- Traffic rules on the Agent's nftables (plan RT-24, ADR 0034 decision 4). The rules always apply now: an App whose
-- network policy was off allowed everything, which ALLOW_ALL keeps within its Environment.
UPDATE "App" SET "ingressNetworkPolicy" = 'ALLOW_ALL', "egressNetworkPolicy" = 'ALLOW_ALL' WHERE "useNetworkPolicy" = false;
UPDATE "App" SET "ingressNetworkPolicy" = 'ENVIRONMENT_ONLY' WHERE "ingressNetworkPolicy" = 'NAMESPACE_ONLY';
UPDATE "App" SET "egressNetworkPolicy" = 'ENVIRONMENT_ONLY' WHERE "egressNetworkPolicy" = 'NAMESPACE_ONLY';
ALTER TABLE "App" RENAME COLUMN "ingressNetworkPolicy" TO "inboundTraffic";
ALTER TABLE "App" RENAME COLUMN "egressNetworkPolicy" TO "outboundTraffic";
ALTER TABLE "App" DROP COLUMN "useNetworkPolicy";

-- A PostgreSQL App's connection pooler gets a private address of its own, named svc-pgb-<appId>.
ALTER TABLE "private_address" ADD COLUMN "role" TEXT NOT NULL DEFAULT 'APP';
ALTER TABLE "private_address" DROP CONSTRAINT "private_address_pkey";
ALTER TABLE "private_address" ADD CONSTRAINT "private_address_pkey" PRIMARY KEY ("appId", "role");
