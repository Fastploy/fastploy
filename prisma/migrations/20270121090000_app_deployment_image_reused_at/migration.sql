-- When a Deployment chose to run an earlier build's image instead of building one.
ALTER TABLE "AppDeployment" ADD COLUMN "imageReusedAt" TIMESTAMP(3);
