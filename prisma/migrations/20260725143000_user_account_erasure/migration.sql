ALTER TABLE "user" ADD COLUMN "deletedAt" TIMESTAMP(3);

CREATE INDEX "user_deletedAt_idx" ON "user"("deletedAt");
