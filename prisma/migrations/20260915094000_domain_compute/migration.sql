-- A domain's wildcard record *.<domain> points at one Compute, so hostnames below it need no
-- DNS change of their own.
ALTER TABLE "Domain" ADD COLUMN "computeId" TEXT;
CREATE INDEX "Domain_computeId_idx" ON "Domain"("computeId");
ALTER TABLE "Domain" ADD CONSTRAINT "Domain_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE SET NULL ON UPDATE CASCADE;
