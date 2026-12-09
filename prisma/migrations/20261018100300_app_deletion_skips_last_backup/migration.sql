-- Someone chose to delete the App without its last Backup, such as after that Backup failed.
ALTER TABLE "App" ADD COLUMN "deletionSkipsLastBackup" BOOLEAN NOT NULL DEFAULT false;
