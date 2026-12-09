-- The worker answers DNS challenges itself (ADR 0034), so no Server asks Fastploy to publish one with these credentials.
DROP INDEX "AcmeDelegation_username_key";
ALTER TABLE "AcmeDelegation" DROP COLUMN "username",
DROP COLUMN "encryptedKey";
