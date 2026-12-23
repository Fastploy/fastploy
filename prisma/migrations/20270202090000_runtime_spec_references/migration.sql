-- Deleting a runtime spec looks for the rows that name it.
CREATE INDEX "AppDeployment_runtimeSpecHash_idx" ON "AppDeployment"("runtimeSpecHash");
CREATE INDEX "replica_runtimeSpecHash_idx" ON "replica"("runtimeSpecHash");
