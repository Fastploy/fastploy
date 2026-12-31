ALTER TABLE "rollout" ADD COLUMN "rollbackPending" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "rollout_rollbackPending_appId_idx" ON "rollout"("rollbackPending", "appId");
