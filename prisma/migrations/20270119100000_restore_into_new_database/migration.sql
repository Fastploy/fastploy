-- A restore into a database Fastploy adds for it, which starts once that database deployed.
ALTER TABLE "RestoreRun" ADD COLUMN "intoNewDatabase" BOOLEAN NOT NULL DEFAULT false;
