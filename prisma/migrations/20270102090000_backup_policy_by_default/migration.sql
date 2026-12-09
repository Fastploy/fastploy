-- A Volume Backup made by default and never saved by a person. Those made before are recognised by the name and the
-- settings Fastploy gives one: "<App> <mount path> backups", daily at 03:30 UTC, kept 7 days, on Fastploy Backups,
-- tested every Sunday at 04:30 UTC. The worker's maintenance pass then removes those of databases that an enabled
-- database Backup schedule covers.
ALTER TABLE "BackupPolicy" ADD COLUMN "byDefault" BOOLEAN NOT NULL DEFAULT false;

UPDATE "BackupPolicy" AS policy
SET "byDefault" = true
FROM "AppVolume" AS volume, "App" AS app, "ObjectStorageConnection" AS storage
WHERE policy."kind" = 'VOLUME'
  AND policy."deletedAt" IS NULL
  AND policy."volumeId" = volume."id"
  AND volume."appId" = app."id"
  AND policy."storageConnectionId" = storage."id"
  AND storage."managed"
  AND policy."name" = app."name" || ' ' || volume."containerMountPath" || ' backups'
  AND policy."enabled"
  AND policy."schedule" = '30 3 * * *'
  AND policy."retentionMode" = 'TIME'
  AND policy."retentionDays" = 7
  AND policy."maxAttempts" = 3
  AND policy."verificationMode" = 'SCHEDULED'
  AND policy."verificationSchedule" = '30 4 * * 0';
