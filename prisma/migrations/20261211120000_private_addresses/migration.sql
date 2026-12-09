-- Private addresses (ADR 0034, "The network"; plan RT-22, RT-23): each App's stable virtual address in 10.43.0.0/16,
-- unique in its Compute, and the network document revision each Server applied.

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN     "netAppliedRevision" TEXT;

-- CreateTable
CREATE TABLE "private_address" (
    "appId" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "private_address_pkey" PRIMARY KEY ("appId")
);

-- CreateIndex
CREATE UNIQUE INDEX "private_address_computeId_address_key" ON "private_address"("computeId", "address");

-- AddForeignKey
ALTER TABLE "private_address" ADD CONSTRAINT "private_address_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "private_address" ADD CONSTRAINT "private_address_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
