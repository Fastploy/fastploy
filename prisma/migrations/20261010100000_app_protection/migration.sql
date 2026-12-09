-- Who reaches an App's hostnames. Apps with basic auth credentials keep their password prompt.
ALTER TABLE "App" ADD COLUMN "protection" TEXT NOT NULL DEFAULT 'NONE';
UPDATE "App" SET "protection" = 'PASSWORD'
WHERE EXISTS (SELECT 1 FROM "AppBasicAuth" WHERE "AppBasicAuth"."appId" = "App"."id");
-- The variable a credential from fastploy.yaml reads its password from at each Deployment.
ALTER TABLE "AppBasicAuth" ADD COLUMN "passwordVariable" TEXT;
