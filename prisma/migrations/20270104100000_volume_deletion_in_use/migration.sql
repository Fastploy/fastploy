-- A deletion the Agent refused because the image was mounted waits for a storage report showing it unmounted.
ALTER TABLE "VolumeDeletion" ADD COLUMN "inUseAt" TIMESTAMP(3);
