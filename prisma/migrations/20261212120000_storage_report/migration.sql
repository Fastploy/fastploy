-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN     "storageReport" JSONB,
ADD COLUMN     "storageReportedAt" TIMESTAMP(3);
