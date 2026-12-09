-- An open deployment that keeps failing with an error that may pass is tried again for a limited time.
ALTER TABLE "AppDeployment" ADD COLUMN "failingSince" TIMESTAMP(3);
