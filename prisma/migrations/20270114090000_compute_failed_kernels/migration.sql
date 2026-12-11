-- CreateTable
CREATE TABLE "ComputeFailedKernel" (
    "computeId" TEXT NOT NULL,
    "release" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "failedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComputeFailedKernel_pkey" PRIMARY KEY ("computeId","release")
);

-- AddForeignKey
ALTER TABLE "ComputeFailedKernel" ADD CONSTRAINT "ComputeFailedKernel_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- FailedKernel keeps the kernels an earlier migration named: one a Server reported can't be told from a wrong report,
-- and a Compute that meets it again records its own.
DELETE FROM "FailedKernel"
WHERE "release" NOT IN ('7.0.0-41-generic', '7.0.0-42-generic', '7.0.0-43-generic', '7.0.0-1015-oracle');
