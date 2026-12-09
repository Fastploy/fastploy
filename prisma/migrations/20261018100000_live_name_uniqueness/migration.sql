-- A Project or Environment being deleted keeps its name until its Apps are gone, which can take minutes.
-- Names only need to be unique among the live ones, so a new one can take the name at once.
DROP INDEX "Project_organizationId_name_key";
CREATE UNIQUE INDEX "Project_live_organizationId_name_key" ON "Project"("organizationId", "name") WHERE "deletionRequestedAt" IS NULL;

DROP INDEX "Environment_projectId_slug_key";
CREATE UNIQUE INDEX "Environment_live_projectId_slug_key" ON "Environment"("projectId", "slug") WHERE "deletionRequestedAt" IS NULL;
