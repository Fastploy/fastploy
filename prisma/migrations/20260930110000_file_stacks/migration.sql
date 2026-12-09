-- fastploy.yaml replaces Compose-managed Stacks. Existing Compose Stacks keep their Apps as an import:
-- nothing is deleted, and their Apps become editable in the dashboard.
UPDATE "StackMember" SET "managedFields" = '[]'
WHERE "stackId" IN (SELECT "id" FROM "Stack" WHERE "configurationMode" = 'COMPOSE');
UPDATE "Stack" SET "configurationMode" = 'IMPORTED', "autoDeploy" = false WHERE "configurationMode" = 'COMPOSE';

ALTER TABLE "Stack" DROP CONSTRAINT "Stack_configurationMode_check";
ALTER TABLE "Stack" ADD CONSTRAINT "Stack_configurationMode_check" CHECK ("configurationMode" IN ('IMPORTED', 'FILE'));
ALTER TABLE "Stack" ALTER COLUMN "configurationMode" SET DEFAULT 'FILE';
ALTER TABLE "Stack" RENAME COLUMN "composePath" TO "sourcePath";

ALTER TABLE "StackDraft" ADD COLUMN "planJson" JSONB,
ADD COLUMN "environmentRevision" TEXT;
