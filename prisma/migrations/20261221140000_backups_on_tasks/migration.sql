-- RT-46: database backups, test restores and restores run as Agent tasks.

-- A task keeps the end of its output its result carried, and may have bundles sealed for it alone.
ALTER TABLE "task" ADD COLUMN "output" TEXT;

-- A sealed artifact is a Deployment's bundle, a pooler's configuration or a task's own bundle: exactly one of them.
ALTER TABLE "sealed_artifact" ADD COLUMN "taskId" TEXT;
ALTER TABLE "sealed_artifact" DROP CONSTRAINT "sealed_artifact_one_owner";
ALTER TABLE "sealed_artifact" ADD CONSTRAINT "sealed_artifact_one_owner"
    CHECK (num_nonnulls("deploymentId", "replicaId", "taskId") = 1);
CREATE INDEX "sealed_artifact_taskId_idx" ON "sealed_artifact"("taskId");
ALTER TABLE "sealed_artifact" ADD CONSTRAINT "sealed_artifact_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backups run as tasks; their Kubernetes Jobs are gone. Continuous PostgreSQL and Volume restores keep theirs until
-- RT-48 and RT-49.
ALTER TABLE "BackupRun" DROP COLUMN "kubernetesJobName",
DROP COLUMN "kubernetesNamespace",
ADD COLUMN "taskId" TEXT;

ALTER TABLE "BackupVerification" ADD COLUMN "taskId" TEXT;

ALTER TABLE "RestoreRun" ADD COLUMN "taskId" TEXT;

-- The worker deletes expired Backups itself: no deletion Job any more.
ALTER TABLE "BackupArtifact" DROP COLUMN "deletionJobName",
ADD COLUMN "postgresExtensions" TEXT[] DEFAULT ARRAY[]::TEXT[], ADD COLUMN "databaseExtensions" TEXT[] DEFAULT ARRAY[]::TEXT[];
