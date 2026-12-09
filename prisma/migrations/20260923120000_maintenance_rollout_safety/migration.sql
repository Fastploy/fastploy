-- The run's start time was never written; it now records when the current phase began.
ALTER TABLE "maintenance_run" RENAME COLUMN "startedAt" TO "phaseStartedAt";

CREATE TYPE "AgentUpdateStatus" AS ENUM ('PENDING', 'STAGED', 'SUCCEEDED', 'FAILED', 'ROLLBACK_PENDING', 'ROLLED_BACK');
ALTER TABLE "AgentUpdateTask" ALTER COLUMN "status" DROP DEFAULT,
    ALTER COLUMN "status" TYPE "AgentUpdateStatus" USING ("status"::"AgentUpdateStatus"),
    ALTER COLUMN "status" SET DEFAULT 'PENDING';
