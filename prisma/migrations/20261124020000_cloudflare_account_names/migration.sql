-- AlterTable
ALTER TABLE "CloudflareConnection" ADD COLUMN     "accountNames" TEXT[] DEFAULT ARRAY[]::TEXT[];
