-- Protocol 1's Server identity (ADR 0031). A generation 2 Server enrolls with an Ed25519 identity key and an age
-- sealing key instead of an Agent credential, a private address and a network interface; its signed requests record
-- their nonces once; and each Compute's k3s server token can be escrowed to its Organization's recovery recipient.
-- Generation 1 rows keep every column they had: the CHECK constraint at the end holds them to it.

-- AlterTable
ALTER TABLE "organization" ADD COLUMN     "recoveryRecipient" TEXT;

-- AlterTable
ALTER TABLE "Compute" ADD COLUMN     "clusterStartedAt" TIMESTAMP(3),
ADD COLUMN     "firstServerId" TEXT,
ADD COLUMN     "generation" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "ComputeNode" ADD COLUMN     "bundleVersion" TEXT,
ADD COLUMN     "capabilities" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "enrollmentRole" TEXT,
ADD COLUMN     "enrollmentTokenId" TEXT,
ADD COLUMN     "fencedAt" TIMESTAMP(3),
ADD COLUMN     "generation" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "identityPublicKey" TEXT,
ADD COLUMN     "observedPublicIpv4" TEXT,
ADD COLUMN     "protocolVersion" INTEGER,
ADD COLUMN     "revokedAt" TIMESTAMP(3),
ADD COLUMN     "sealingKeySignature" TEXT,
ADD COLUMN     "sealingPublicKey" TEXT,
ALTER COLUMN "privateIp" DROP NOT NULL,
ALTER COLUMN "networkInterface" DROP NOT NULL,
ALTER COLUMN "agentCredentialHash" DROP NOT NULL;

-- CreateTable
CREATE TABLE "AgentRequestNonce" (
    "serverId" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentRequestNonce_pkey" PRIMARY KEY ("serverId","nonce")
);

-- CreateTable
CREATE TABLE "ComputeTokenEscrow" (
    "computeId" TEXT NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "recipientFingerprint" TEXT NOT NULL,
    "sealedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeTokenEscrow_pkey" PRIMARY KEY ("computeId")
);

-- CreateIndex
CREATE INDEX "AgentRequestNonce_expiresAt_idx" ON "AgentRequestNonce"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Compute_firstServerId_key" ON "Compute"("firstServerId");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeNode_identityPublicKey_key" ON "ComputeNode"("identityPublicKey");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeNode_enrollmentTokenId_key" ON "ComputeNode"("enrollmentTokenId");

-- AddForeignKey
ALTER TABLE "Compute" ADD CONSTRAINT "Compute_firstServerId_fkey" FOREIGN KEY ("firstServerId") REFERENCES "ComputeNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRequestNonce" ADD CONSTRAINT "AgentRequestNonce_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeTokenEscrow" ADD CONSTRAINT "ComputeTokenEscrow_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A generation 1 Server keeps its Agent credential, private address and interface and has no identity; a generation
-- 2 Server has an identity and a sealing key and none of the old Agent's columns.
ALTER TABLE "ComputeNode" ADD CONSTRAINT "ComputeNode_generation_identity_check" CHECK (
    ("generation" = 1
        AND "privateIp" IS NOT NULL AND "networkInterface" IS NOT NULL AND "agentCredentialHash" IS NOT NULL
        AND "identityPublicKey" IS NULL AND "sealingPublicKey" IS NULL)
    OR ("generation" = 2
        AND "identityPublicKey" IS NOT NULL AND "sealingPublicKey" IS NOT NULL
        AND "agentCredentialHash" IS NULL)
);

-- A Server is of its Compute's generation, and a Compute that has Servers keeps its generation.
CREATE FUNCTION "compute_node_generation_matches"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."generation" IS DISTINCT FROM (SELECT "generation" FROM "Compute" WHERE "id" = NEW."computeId") THEN
        RAISE EXCEPTION 'A Server''s generation must be its Compute''s.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER "ComputeNode_generation_matches_compute"
    BEFORE INSERT OR UPDATE OF "generation", "computeId" ON "ComputeNode"
    FOR EACH ROW EXECUTE FUNCTION "compute_node_generation_matches"();

CREATE FUNCTION "compute_generation_keeps_servers"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM "ComputeNode" WHERE "computeId" = NEW."id" AND "generation" <> NEW."generation") THEN
        RAISE EXCEPTION 'A Compute with Servers keeps its generation.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER "Compute_generation_keeps_servers"
    BEFORE UPDATE OF "generation" ON "Compute"
    FOR EACH ROW EXECUTE FUNCTION "compute_generation_keeps_servers"();

-- An escrow names its recipient by the 128-bit fingerprint the installer prints.
ALTER TABLE "ComputeTokenEscrow" ADD CONSTRAINT "ComputeTokenEscrow_recipientFingerprint_check" CHECK (
    "recipientFingerprint" ~ '^[a-f0-9]{32}$'
);
