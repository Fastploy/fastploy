-- Databases get a role of their own: every Server that ran them keeps doing so.
ALTER TABLE "ComputeNode" ALTER COLUMN "roles" SET DEFAULT ARRAY['general', 'database', 'ingress']::TEXT[];
UPDATE "ComputeNode" SET "roles" = array_append("roles", 'database') WHERE 'general' = ANY("roles") AND NOT 'database' = ANY("roles");

ALTER TABLE "ComputeRegistrationToken" ALTER COLUMN "serverRoles" SET DEFAULT ARRAY['general', 'database', 'ingress']::TEXT[];
UPDATE "ComputeRegistrationToken" SET "serverRoles" = array_append("serverRoles", 'database') WHERE 'general' = ANY("serverRoles") AND NOT 'database' = ANY("serverRoles");

ALTER TABLE "App" ADD COLUMN "chosenServerId" TEXT;
CREATE INDEX "App_chosenServerId_idx" ON "App"("chosenServerId");
ALTER TABLE "App" ADD CONSTRAINT "App_chosenServerId_fkey" FOREIGN KEY ("chosenServerId") REFERENCES "ComputeNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;
