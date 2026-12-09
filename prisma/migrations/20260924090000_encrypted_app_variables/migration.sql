-- App variables, shared variables and file mount contents are stored encrypted. Their old values
-- were plaintext or a different format and SQL cannot encrypt them, so they are reset: Fastploy
-- has no users yet. Deployment snapshots hold App variables in the old format and go with them.
DELETE FROM "AppDeployment";
DELETE FROM "AppFileMount";
DELETE FROM "EnvironmentVariables";

ALTER TABLE "App" DROP COLUMN "envVars",
ADD COLUMN "encryptedVariables" TEXT;

ALTER TABLE "AppFileMount" RENAME COLUMN "content" TO "encryptedContent";

ALTER TABLE "EnvironmentVariables" RENAME COLUMN "encryptedEnvVars" TO "encryptedVariables";
