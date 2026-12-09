ALTER TABLE "session"
ADD COLUMN "operatorStepUpHash" TEXT,
ADD COLUMN "operatorStepUpExpiresAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "session_operatorStepUpHash_key" ON "session"("operatorStepUpHash");
CREATE INDEX "session_operatorStepUpExpiresAt_idx" ON "session"("operatorStepUpExpiresAt");
