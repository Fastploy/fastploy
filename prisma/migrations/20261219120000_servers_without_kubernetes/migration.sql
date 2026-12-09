-- Servers without Kubernetes (ADR 0034 decision 11, plan RT-55): no Control Servers and no Standard or Highly
-- available Compute, so the Compute's topology, the Server's Kubernetes role and the setup codes' purposes go. A setup
-- code names the roles its Server joins with; each Server keeps its runtime's facts from its hello, and whether its
-- Replicas are out of every endpoint, as before a restart.
ALTER TABLE "Compute" DROP COLUMN "topology";

ALTER TABLE "ComputeNode" DROP COLUMN "role",
    ADD COLUMN "osVersion" TEXT,
    ADD COLUMN "kernelVersion" TEXT,
    ADD COLUMN "containerdVersion" TEXT,
    ADD COLUMN "endpointsWithdrawnAt" TIMESTAMP(3);

DELETE FROM "ComputeRegistrationToken" WHERE "purpose" <> 'SERVER';
DROP INDEX "ComputeRegistrationToken_computeId_purpose_idx";
ALTER TABLE "ComputeRegistrationToken" DROP COLUMN "purpose",
    DROP COLUMN "serverRole",
    ADD COLUMN "serverRoles" TEXT[] DEFAULT ARRAY['general', 'ingress']::TEXT[];
CREATE INDEX "ComputeRegistrationToken_computeId_idx" ON "ComputeRegistrationToken"("computeId");
