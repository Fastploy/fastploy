ALTER TABLE "session" ADD COLUMN "impersonatedBy" TEXT;

ALTER TABLE "user"
    DROP COLUMN "isPlatformAdmin",
    ADD COLUMN "role" TEXT NOT NULL DEFAULT 'user',
    ADD COLUMN "banned" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "banReason" TEXT,
    ADD COLUMN "banExpires" TIMESTAMP(3);

ALTER TABLE "organization"
    ADD COLUMN "platformStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
    ADD COLUMN "suspendedAt" TIMESTAMP(3),
    ADD COLUMN "suspendedReason" TEXT;

CREATE TABLE "platform_bootstrap_claim" (
    "id" TEXT NOT NULL DEFAULT 'platform-owner-bootstrap',
    "claimedByUserId" TEXT NOT NULL,
    "tokenFingerprint" TEXT NOT NULL,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL DEFAULT 'environment',
    CONSTRAINT "platform_bootstrap_claim_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "platform_invitation" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "invitedByUserId" TEXT NOT NULL,
    "acceptedByUserId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "platform_invitation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "platform_audit_event" (
    "id" TEXT NOT NULL,
    "actorUserId" TEXT,
    "actorEmail" TEXT,
    "actorRole" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT,
    "organizationId" TEXT,
    "outcome" TEXT NOT NULL DEFAULT 'SUCCESS',
    "reason" TEXT,
    "requestId" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "platform_audit_event_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "platform_bootstrap_claim_claimedByUserId_key" ON "platform_bootstrap_claim"("claimedByUserId");
CREATE UNIQUE INDEX "platform_invitation_tokenHash_key" ON "platform_invitation"("tokenHash");
CREATE INDEX "platform_invitation_email_expiresAt_idx" ON "platform_invitation"("email", "expiresAt");
CREATE INDEX "platform_invitation_invitedByUserId_idx" ON "platform_invitation"("invitedByUserId");
CREATE INDEX "platform_audit_event_createdAt_idx" ON "platform_audit_event"("createdAt");
CREATE INDEX "platform_audit_event_actorUserId_createdAt_idx" ON "platform_audit_event"("actorUserId", "createdAt");
CREATE INDEX "platform_audit_event_organizationId_createdAt_idx" ON "platform_audit_event"("organizationId", "createdAt");
CREATE INDEX "platform_audit_event_action_createdAt_idx" ON "platform_audit_event"("action", "createdAt");

ALTER TABLE "platform_bootstrap_claim" ADD CONSTRAINT "platform_bootstrap_claim_claimedByUserId_fkey" FOREIGN KEY ("claimedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "platform_invitation" ADD CONSTRAINT "platform_invitation_invitedByUserId_fkey" FOREIGN KEY ("invitedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "platform_invitation" ADD CONSTRAINT "platform_invitation_acceptedByUserId_fkey" FOREIGN KEY ("acceptedByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "platform_audit_event" ADD CONSTRAINT "platform_audit_event_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
