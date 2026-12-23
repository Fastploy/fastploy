-- Every Compute and Server is of the runtime's one kind, so nothing tells kinds apart: the columns only the first
-- Compute layer filled, and the triggers and the check that kept the kinds apart, go. No row is deleted.
DROP TRIGGER "ComputeNode_generation_matches_compute" ON "ComputeNode";
DROP TRIGGER "Compute_generation_keeps_servers" ON "Compute";
DROP FUNCTION "compute_node_generation_matches"();
DROP FUNCTION "compute_generation_keeps_servers"();

-- The check demanded both keys of every Server; the columns do from here on.
ALTER TABLE "ComputeNode" DROP CONSTRAINT "ComputeNode_generation_identity_check";
ALTER TABLE "ComputeNode"
    ALTER COLUMN "identityPublicKey" SET NOT NULL,
    ALTER COLUMN "sealingPublicKey" SET NOT NULL,
    DROP COLUMN "generation",
    DROP COLUMN "privateIp",
    DROP COLUMN "networkInterface",
    DROP COLUMN "agentCredentialHash";

ALTER TABLE "Compute"
    DROP COLUMN "generation",
    DROP COLUMN "privateNetworkCidr",
    DROP COLUMN "agentCredentialHash",
    DROP COLUMN "agentVersion",
    DROP COLUMN "agentEnrolledAt",
    DROP COLUMN "agentLastSeenAt",
    DROP COLUMN "agentRevokedAt";
