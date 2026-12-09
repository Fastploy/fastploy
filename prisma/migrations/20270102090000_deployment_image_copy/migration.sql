-- A PostgreSQL Deployment waits, still PENDING, while the worker copies its images into the Compute's registry.
ALTER TABLE "AppDeployment" ADD COLUMN "imageCopyStartedAt" TIMESTAMP(3);
