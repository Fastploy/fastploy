-- Better Auth reads the Organization role, so members of the admin User Group are Organization admins.
UPDATE "member" SET "role" = 'admin'
WHERE "role" = 'member'
  AND "userGroupId" IN (SELECT "id" FROM "UserGroup" WHERE "name" = 'admin');
