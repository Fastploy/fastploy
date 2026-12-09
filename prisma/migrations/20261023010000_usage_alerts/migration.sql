-- Usage Alerts: Fastploy opens an Alert when a Server's or App's usage stays past a level for some minutes,
-- read from the usage history. Each Organization may turn each kind off or change its level.

-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_CPU_HIGH';
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_MEMORY_HIGH';
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_DISK_HIGH';
ALTER TYPE "AlertKind" ADD VALUE 'APP_CPU_HIGH';
ALTER TYPE "AlertKind" ADD VALUE 'APP_MEMORY_HIGH';
ALTER TYPE "AlertKind" ADD VALUE 'APP_SERVER_ERRORS';
ALTER TYPE "AlertKind" ADD VALUE 'APP_SLOW_RESPONSES';

-- CreateTable
CREATE TABLE "UsageAlertRule" (
    "organizationId" TEXT NOT NULL,
    "kind" "AlertKind" NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "threshold" DOUBLE PRECISION NOT NULL,
    "minutes" INTEGER NOT NULL,

    CONSTRAINT "UsageAlertRule_pkey" PRIMARY KEY ("organizationId","kind")
);

-- AddForeignKey
ALTER TABLE "UsageAlertRule" ADD CONSTRAINT "UsageAlertRule_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

