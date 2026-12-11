-- A dump's restore runs its task again once its database's Volume grew, and to put the copy saved first back.
ALTER TABLE "RestoreRun" ADD COLUMN "attempt" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "puttingBack" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "databaseEmptied" BOOLEAN NOT NULL DEFAULT false;
