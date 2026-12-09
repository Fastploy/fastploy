-- The GitHub deployment a Deployment from GitHub is reported to, so its statuses reach the same one after a
-- restart.
ALTER TABLE "AppDeployment" ADD COLUMN "githubDeploymentId" TEXT;
ALTER TABLE "StackDeployment" ADD COLUMN "githubDeploymentId" TEXT;
