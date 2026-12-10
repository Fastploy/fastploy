-- A failed restore point stays listed, holding nothing on its Server, once the Server deleted whatever it left.
ALTER TABLE "VolumeSnapshot" ADD COLUMN "clearedAt" TIMESTAMP(3);
