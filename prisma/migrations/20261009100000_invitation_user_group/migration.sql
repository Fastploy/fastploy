-- The group an invited person joins with, chosen by the admin who invites them.
ALTER TABLE "invitation" ADD COLUMN "userGroupId" TEXT;
