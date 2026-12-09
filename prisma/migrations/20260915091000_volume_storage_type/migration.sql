-- Volumes describe outcomes (replicated or local, shared or single-replica) instead of Kubernetes
-- storage classes and access modes. The Kubernetes layer derives those from these two fields.
ALTER TABLE "AppVolume" ADD COLUMN "storageType" TEXT NOT NULL DEFAULT 'REPLICATED';
ALTER TABLE "AppVolume" ADD COLUMN "sharedAccess" BOOLEAN NOT NULL DEFAULT false;
UPDATE "AppVolume" SET "storageType" = 'LOCAL' WHERE "storageClassName" = 'local-path';
UPDATE "AppVolume" SET "sharedAccess" = true WHERE "accessMode" = 'ReadWriteMany';
ALTER TABLE "AppVolume" DROP COLUMN "accessMode";
ALTER TABLE "AppVolume" DROP COLUMN "storageClassName";
