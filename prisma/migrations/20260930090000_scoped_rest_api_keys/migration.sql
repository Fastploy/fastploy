-- REST API keys can be limited to a role and to some Projects and Environments, and record their last use.
ALTER TABLE "RestApiKey" ADD COLUMN "role" TEXT NOT NULL DEFAULT 'FULL',
ADD COLUMN "projectIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "environmentIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "source" TEXT NOT NULL DEFAULT 'SETTINGS',
ADD COLUMN "lastUsedAt" TIMESTAMP(3);

ALTER TABLE "RestApiKey" ADD CONSTRAINT "RestApiKey_role_check" CHECK ("role" IN ('FULL', 'DEPLOY', 'READ'));
ALTER TABLE "RestApiKey" ADD CONSTRAINT "RestApiKey_source_check" CHECK ("source" IN ('SETTINGS', 'CLI'));
