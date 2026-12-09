-- A Continuous PostgreSQL Test restore replays its WAL and keeps where recovery stopped, so the Backups page says up to
-- when its schedule is restorable.
ALTER TABLE "BackupVerification" ADD COLUMN "recoveredLsn" TEXT,
    ADD COLUMN "recoveredAt" TIMESTAMP(3);
