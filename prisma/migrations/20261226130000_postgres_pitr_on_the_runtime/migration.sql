-- RT-49: Continuous PostgreSQL Backups on Fastploy's runtime: the WAL stream is a Replica of role BACKUP, WAL goes
-- to one generation per swap of the database's data (a restore, a PostgreSQL upgrade or its Undo), and a restore
-- records where recovery stopped. Kubernetes' Jobs and cutover are gone.

-- AlterTable
ALTER TABLE "BackupPolicy" ADD COLUMN     "walGeneration" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "walGenerationAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "BackupArtifact" ADD COLUMN     "walGeneration" INTEGER;

-- AlterTable
ALTER TABLE "BackupVerification" DROP COLUMN "kubernetesJobName";

-- AlterTable
ALTER TABLE "RestoreRun" DROP COLUMN "kubernetesJobName",
DROP COLUMN "kubernetesNamespace",
DROP COLUMN "originalProviderReference",
DROP COLUMN "physicalCutover",
DROP COLUMN "replacementProviderReference",
ADD COLUMN     "recoveredAt" TIMESTAMP(3),
ADD COLUMN     "recoveredLsn" TEXT;

-- AlterTable
ALTER TABLE "replica" ADD COLUMN     "backupPolicyId" TEXT;

-- CreateIndex
CREATE INDEX "replica_backupPolicyId_idx" ON "replica"("backupPolicyId");

-- AddForeignKey
ALTER TABLE "replica" ADD CONSTRAINT "replica_backupPolicyId_fkey" FOREIGN KEY ("backupPolicyId") REFERENCES "BackupPolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

