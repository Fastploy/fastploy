-- Only a verified Domain reserves a hostname across Organizations: an App domain of an unverified one names its
-- Organization, which keeps it apart from everyone else's.
ALTER TABLE "AppDomain" ADD COLUMN "unverifiedIn" TEXT NOT NULL DEFAULT '';

UPDATE "AppDomain" SET "unverifiedIn" = "Domain"."organizationId"
FROM "Domain"
WHERE "Domain"."id" = "AppDomain"."domainId" AND "Domain"."status" <> 'VERIFIED';

DROP INDEX "AppDomain_hostname_pathPrefix_key";
CREATE UNIQUE INDEX "AppDomain_hostname_pathPrefix_unverifiedIn_key" ON "AppDomain"("hostname", "pathPrefix", "unverifiedIn");
