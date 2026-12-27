ALTER TABLE "replica" ADD COLUMN "servedSince" TIMESTAMP(3);
UPDATE "replica" SET "servedSince" = "readySince" WHERE "ready";
