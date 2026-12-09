-- Connection poolers on the runtime and PostgreSQL images in each Compute's registry (plan RT-44c). A pooler is a
-- Replica of role POOLER with a spec and a sealed configuration of its own; an App's own Replicas are APP.
ALTER TABLE "replica" ADD COLUMN "role" TEXT NOT NULL DEFAULT 'APP',
ADD COLUMN "runtimeSpecHash" TEXT,
ADD COLUMN "configHash" TEXT;

DROP INDEX "replica_appId_idx";
CREATE INDEX "replica_appId_role_idx" ON "replica"("appId", "role");

ALTER TABLE "replica" ADD CONSTRAINT "replica_runtimeSpecHash_fkey" FOREIGN KEY ("runtimeSpecHash") REFERENCES "runtime_spec"("specHash") ON DELETE SET NULL ON UPDATE CASCADE;

-- A sealed artifact is a Deployment's bundle or a pooler's configuration, never both.
ALTER TABLE "sealed_artifact" ALTER COLUMN "deploymentId" DROP NOT NULL,
ADD COLUMN "replicaId" TEXT;

CREATE UNIQUE INDEX "sealed_artifact_replicaId_key" ON "sealed_artifact"("replicaId");

ALTER TABLE "sealed_artifact" ADD CONSTRAINT "sealed_artifact_replicaId_fkey" FOREIGN KEY ("replicaId") REFERENCES "replica"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "sealed_artifact" ADD CONSTRAINT "sealed_artifact_one_owner" CHECK (("deploymentId" IS NULL) <> ("replicaId" IS NULL));

ALTER TABLE "Compute" ADD COLUMN "postgresImagesMirrored" TEXT;
