-- How often a WAL stream uploads the changes of a WAL segment that is not full yet: EVERY_MINUTE | EVERY_5_SECONDS.
ALTER TABLE "BackupPolicy" ADD COLUMN "walUpload" TEXT NOT NULL DEFAULT 'EVERY_MINUTE';
