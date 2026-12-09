-- The registry, one per Compute (plan RT-51, from #393's DA7). The runtime runs each Compute's registry on one of its
-- Servers over the Compute's object storage, behind the Agent's auth proxy; the control plane keeps its key and asks
-- for its garbage collection. Images are kept only in object storage: the on-Server option goes, and a Compute that
-- chose it keeps its images on Fastploy's storage, the default. A Storage Connection chosen before stays chosen.

-- AlterTable
ALTER TABLE "Compute" ADD COLUMN     "registryCollectRequestedAt" TIMESTAMP(3),
ADD COLUMN     "registryKey" TEXT,
ADD COLUMN     "registryRedeployedAt" TIMESTAMP(3);

DELETE FROM "ComputeSetting" WHERE "name" = 'registryStorageLocation' AND "value" = 'internal-registry-location';
