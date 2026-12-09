-- Fastploy Backups: each Organization's Storage Connection on the platform's own bucket.
ALTER TABLE "ObjectStorageConnection" ADD COLUMN "managed" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "ObjectStorageConnection_organizationId_managed_key"
    ON "ObjectStorageConnection" ("organizationId") WHERE "managed";
