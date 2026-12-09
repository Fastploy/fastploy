-- Admin is the member's role, and a group says what a member may do. Every statement can run again safely.

-- A group can read and deploy every Project of its Organization, new ones included.
ALTER TABLE "UserGroup" ADD COLUMN IF NOT EXISTS "everyProject" BOOLEAN NOT NULL DEFAULT false;

-- Members of the admin group become admins, unless they own the Organization.
UPDATE "member" SET "role" = 'admin'
WHERE "role" <> 'owner'
  AND "userGroupId" IN (SELECT "id" FROM "UserGroup" WHERE "name" = 'admin');

-- An invitation to the admin group invites an admin.
UPDATE "invitation" SET "role" = 'admin', "userGroupId" = NULL
WHERE "userGroupId" IN (SELECT "id" FROM "UserGroup" WHERE "name" = 'admin');

DELETE FROM "UserGroup" WHERE "name" = 'admin';

-- Owners and admins may do everything, so they need no group.
UPDATE "member" SET "userGroupId" = NULL WHERE "role" IN ('owner', 'admin') AND "userGroupId" IS NOT NULL;

-- A custom group named like a role or the Member group, in any case, keeps its permissions under a name of its
-- own: its id makes it unique, and the built-in Member group is left alone.
UPDATE "UserGroup" SET "name" = "name" || ' (custom ' || left("id", 8) || ')'
WHERE lower("name") IN ('admin', 'owner', 'member')
  AND NOT ("name" = 'Member' AND "everyProject" = true);

-- Every Organization gets the built-in Member group: it reads and deploys every Project.
INSERT INTO "UserGroup" ("id", "organizationId", "name", "everyProject", "canAccessBackups", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, "id", 'Member', true, false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "organization"
ON CONFLICT ("organizationId", "name") DO NOTHING;
