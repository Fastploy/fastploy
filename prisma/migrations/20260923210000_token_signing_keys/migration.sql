-- Fastploy signs short-lived identity tokens (ES256) for services such as Zeeli Vault. Private keys are
-- encrypted with FP_ENCRYPTION_KEY; retired keys stay published for a day.

-- CreateTable
CREATE TABLE "TokenSigningKey" (
    "kid" TEXT NOT NULL,
    "publicJwk" JSONB NOT NULL,
    "encryptedPrivateKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retiredAt" TIMESTAMP(3),

    CONSTRAINT "TokenSigningKey_pkey" PRIMARY KEY ("kid")
);

-- CreateIndex
CREATE INDEX "TokenSigningKey_retiredAt_idx" ON "TokenSigningKey"("retiredAt");
