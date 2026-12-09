-- Fastploy OS ships as one versioned unit. A maintenance release rolls out an OS version, and each
-- run steps through the components that differ from it instead of targeting one component.
DELETE FROM "maintenance_release";
DROP INDEX "maintenance_release_component_targetVersion_idx";
ALTER TABLE "maintenance_release" DROP COLUMN "component";
ALTER TABLE "maintenance_release" DROP COLUMN "targetVersion";
ALTER TABLE "maintenance_release" ADD COLUMN "osVersion" TEXT NOT NULL;
CREATE INDEX "maintenance_release_osVersion_idx" ON "maintenance_release"("osVersion");

ALTER TABLE "maintenance_run" DROP COLUMN "sourceVersion";
ALTER TABLE "maintenance_run" DROP COLUMN "backupReference";
ALTER TABLE "maintenance_run" ADD COLUMN "component" TEXT;
ALTER TABLE "maintenance_run" ADD COLUMN "backups" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "maintenance_run" ADD CONSTRAINT "maintenance_run_component_check" CHECK ("component" IN ('K3S', 'LONGHORN'));
