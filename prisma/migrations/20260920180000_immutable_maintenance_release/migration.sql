ALTER TABLE "maintenance_release" ADD COLUMN "target" JSONB NOT NULL DEFAULT '{}',
    ADD COLUMN "canaryComputeIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "stage" TEXT NOT NULL DEFAULT 'CANARY';
ALTER TABLE "maintenance_run" ADD COLUMN "phase" TEXT NOT NULL DEFAULT 'PREFLIGHT';
UPDATE "maintenance_run" SET "phase" = "state" WHERE "state" IN ('BACKUP', 'UPGRADING', 'VERIFYING');
-- Existing releases have no trustworthy target snapshot and require a new draft.
UPDATE "maintenance_release" SET "state" = 'PAUSED' WHERE "state" = 'RUNNING';
