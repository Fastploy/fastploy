-- A Deploy Webhook ID is a bearer secret, so only its SHA-256 hash is stored. The hash of each existing ID
-- is computed here, so every Webhook URL customers already use keeps deploying.
ALTER TABLE "App" RENAME COLUMN "webhookId" TO "webhookIdHash";
UPDATE "App"
SET "webhookIdHash" = encode(sha256(convert_to("webhookIdHash", 'UTF8')), 'hex')
WHERE "webhookIdHash" IS NOT NULL;
ALTER INDEX "App_webhookId_key" RENAME TO "App_webhookIdHash_key";

-- The JWKS derives each public key from its encrypted private key, so a key written straight into the
-- database without FP_ENCRYPTION_KEY is never published.
ALTER TABLE "TokenSigningKey" DROP COLUMN "publicJwk";
