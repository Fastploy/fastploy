-- Generation 1 and Kubernetes leave the control plane (RT-8b of the runtime plan, ADR 0034): the Compute's network
-- mode, the first Server and its cluster start, the recovery key and the token escrow it sealed, the enrollment role,
-- the update protocol of generation 1's Server Agent, and managed maintenance with its Alert.

ALTER TABLE "Compute" DROP CONSTRAINT "Compute_firstServerId_fkey";
DROP INDEX "Compute_firstServerId_key";
ALTER TABLE "Compute" DROP COLUMN "networkMode",
DROP COLUMN "firstServerId",
DROP COLUMN "clusterStartedAt";

ALTER TABLE "organization" DROP COLUMN "recoveryRecipient";

ALTER TABLE "ComputeNode" DROP COLUMN "enrollmentRole",
DROP COLUMN "updateProtocolVersion";

DROP TABLE "ComputeTokenEscrow";
DROP TABLE "maintenance_run";
DROP TABLE "maintenance_release";

DELETE FROM "Alert" WHERE "kind" = 'OS_UPDATE_FAILED';
DELETE FROM "UsageAlertRule" WHERE "kind" = 'OS_UPDATE_FAILED';
CREATE TYPE "AlertKind_new" AS ENUM (
    'REPLICA_CRASH_LOOP',
    'REPLICA_OUT_OF_MEMORY',
    'IMAGE_PULL_FAILED',
    'DEPLOYMENT_FAILED',
    'SERVER_OFFLINE',
    'BACKUP_FAILED',
    'BACKUP_OVERDUE',
    'CERTIFICATE_FAILED',
    'CERTIFICATE_EXPIRING',
    'VOLUME_FULL',
    'SERVER_SECURITY_UPDATES',
    'SERVER_PORT_EXPOSED',
    'SERVER_PORT_BLOCKED',
    'SERVER_OS_UNSUPPORTED',
    'SERVER_SECURITY_RISK',
    'SYSTEM_UPDATE_FAILED',
    'SERVER_UNHEALTHY',
    'VOLUME_UNHEALTHY',
    'BACKUP_STUCK',
    'APP_NOT_RUNNING',
    'SERVER_CPU_HIGH',
    'SERVER_MEMORY_HIGH',
    'SERVER_DISK_HIGH',
    'APP_CPU_HIGH',
    'APP_MEMORY_HIGH',
    'APP_SERVER_ERRORS',
    'APP_SLOW_RESPONSES',
    'SERVER_SIGN_IN',
    'SCHEDULED_JOB_FAILED',
    'SERVER_WORK_FAILED'
);
ALTER TABLE "Alert" ALTER COLUMN "kind" TYPE "AlertKind_new" USING ("kind"::text::"AlertKind_new");
ALTER TABLE "UsageAlertRule" ALTER COLUMN "kind" TYPE "AlertKind_new" USING ("kind"::text::"AlertKind_new");
ALTER TYPE "AlertKind" RENAME TO "AlertKind_old";
ALTER TYPE "AlertKind_new" RENAME TO "AlertKind";
DROP TYPE "AlertKind_old";
