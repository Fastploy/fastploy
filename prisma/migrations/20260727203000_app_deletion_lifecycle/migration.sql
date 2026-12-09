ALTER TABLE "App"
ADD COLUMN "deletionStatus" TEXT,
ADD COLUMN "deletionError" TEXT,
ADD COLUMN "deletionAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "deletionRequestedAt" TIMESTAMP(3),
ADD COLUMN "deletionStartedAt" TIMESTAMP(3);

CREATE INDEX "App_deletionStatus_deletionRequestedAt_idx"
ON "App"("deletionStatus", "deletionRequestedAt");
