-- A restore to the latest data records where the database stopped, which it replayed to.
ALTER TABLE "RestoreRun" ADD COLUMN "stoppedLsn" TEXT;
