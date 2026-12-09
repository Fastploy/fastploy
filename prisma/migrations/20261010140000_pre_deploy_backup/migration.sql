-- Backs up the databases an App references before its pre-deploy command runs.
ALTER TABLE "App" ADD COLUMN "preDeployBackup" BOOLEAN NOT NULL DEFAULT false;
