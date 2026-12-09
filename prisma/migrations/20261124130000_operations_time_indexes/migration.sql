-- The console's Operations list reads every kind newest first, then by ID, and pages by both.
CREATE INDEX "AppDeployment_createdAt_id_idx" ON "AppDeployment"("createdAt", "id");
CREATE INDEX "StackDeployment_createdAt_id_idx" ON "StackDeployment"("createdAt", "id");
CREATE INDEX "BackupRun_createdAt_id_idx" ON "BackupRun"("createdAt", "id");
CREATE INDEX "RestoreRun_createdAt_id_idx" ON "RestoreRun"("createdAt", "id");
CREATE INDEX "StackLifecycleOperation_createdAt_id_idx" ON "StackLifecycleOperation"("createdAt", "id");
