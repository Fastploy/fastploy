-- Runtime specs (ADR 0034, "State in PostgreSQL"; plan RT-25): how each Deployment's Replicas run, one row per
-- distinct spec, and the workloads document revision each Server applied.

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN     "workloadsAppliedRevision" TEXT;

-- AlterTable
ALTER TABLE "AppDeployment" ADD COLUMN     "runtimeSpecHash" TEXT;

-- CreateTable
CREATE TABLE "runtime_spec" (
    "specHash" TEXT NOT NULL,
    "encryptedSpec" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "runtime_spec_pkey" PRIMARY KEY ("specHash")
);

-- AddForeignKey
ALTER TABLE "AppDeployment" ADD CONSTRAINT "AppDeployment_runtimeSpecHash_fkey" FOREIGN KEY ("runtimeSpecHash") REFERENCES "runtime_spec"("specHash") ON DELETE SET NULL ON UPDATE CASCADE;

