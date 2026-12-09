-- A stopped App stays stopped: deploys keep it at zero Replicas and its scheduled jobs pause.
ALTER TABLE "App" ADD COLUMN "desiredState" TEXT NOT NULL DEFAULT 'RUNNING';

-- Server conditions, Volume health, and backup or restore runs past their deadline.
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_UNHEALTHY';
ALTER TYPE "AlertKind" ADD VALUE 'VOLUME_UNHEALTHY';
ALTER TYPE "AlertKind" ADD VALUE 'BACKUP_STUCK';
