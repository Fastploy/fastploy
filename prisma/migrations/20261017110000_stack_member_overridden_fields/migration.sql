-- Fields fastploy.yaml sets that someone saved in the dashboard since the file last applied.
ALTER TABLE "StackMember" ADD COLUMN "overriddenFields" TEXT NOT NULL DEFAULT '[]';
