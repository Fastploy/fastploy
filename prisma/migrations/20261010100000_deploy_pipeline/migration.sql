-- A push that arrives while a Stack Deployment runs deploys once that one ends; the newest push replaces an older one.
ALTER TABLE "Stack" ADD COLUMN "queuedCommitSha" TEXT;

-- Sending an apply again with the same key returns the deployment it started.
ALTER TABLE "StackDeployment" ADD COLUMN "idempotencyKey" TEXT;
CREATE UNIQUE INDEX "StackDeployment_stackId_idempotencyKey_key" ON "StackDeployment"("stackId", "idempotencyKey");

-- Where a failed Deployment stopped, so the CLI can say it and exit with its code.
ALTER TABLE "AppDeployment" ADD COLUMN "failedStage" TEXT;
