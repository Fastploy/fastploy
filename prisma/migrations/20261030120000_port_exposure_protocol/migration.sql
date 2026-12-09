-- DropIndex
DROP INDEX "AppPortExposure_computeId_externalPort_key";

-- AlterTable
ALTER TABLE "AppPortExposure" ADD COLUMN     "keepClientAddress" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "AppPortExposure_computeId_externalPort_protocol_key" ON "AppPortExposure"("computeId", "externalPort", "protocol");
