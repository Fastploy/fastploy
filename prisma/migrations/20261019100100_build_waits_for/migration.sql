-- A Deployment waits for another App's build of the same commit and build inputs instead of building it again.
ALTER TABLE "AppDeployment" ADD COLUMN "buildWaitsForId" TEXT;

CREATE INDEX "AppDeployment_buildWaitsForId_idx" ON "AppDeployment"("buildWaitsForId");

ALTER TABLE "AppDeployment" ADD CONSTRAINT "AppDeployment_buildWaitsForId_fkey" FOREIGN KEY ("buildWaitsForId") REFERENCES "AppDeployment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
