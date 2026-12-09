-- A Continuous PostgreSQL policy's WAL credential is held per Server: the stream on the database's Server and one
-- handing over on the Server it moved away from each hold their own.
DROP INDEX "ComputeCredential_computeId_consumer_subject_key";

CREATE UNIQUE INDEX "ComputeCredential_computeId_consumer_subject_serverId_key" ON "ComputeCredential"("computeId", "consumer", "subject", "serverId");
