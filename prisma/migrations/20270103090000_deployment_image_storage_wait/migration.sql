-- A Deployment's image copy waits while the Compute's image storage frees space.
ALTER TABLE "AppDeployment" ADD COLUMN "imageStorageBusySince" TIMESTAMP(3);
