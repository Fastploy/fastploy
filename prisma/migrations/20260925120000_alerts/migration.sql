-- Alerts: Fastploy opens one Alert per subject and kind when production breaks, and queues one
-- delivery per recipient when it opens and when it resolves.
--
-- Webhook payloads are now signed. The signing secret is encrypted with FP_ENCRYPTION_KEY, which
-- SQL cannot do, so saved webhooks are removed and must be added again: Fastploy has no users yet.
DELETE FROM "NotificationWebhook";

-- CreateEnum
CREATE TYPE "AlertKind" AS ENUM ('REPLICA_CRASH_LOOP', 'REPLICA_OUT_OF_MEMORY', 'IMAGE_PULL_FAILED', 'DEPLOYMENT_FAILED', 'SERVER_OFFLINE', 'BACKUP_FAILED', 'CERTIFICATE_FAILED', 'CERTIFICATE_EXPIRING', 'VOLUME_FULL', 'OS_UPDATE_FAILED');

-- AlterTable
ALTER TABLE "organization" ADD COLUMN     "alertEmails" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "member" ADD COLUMN     "alertEmails" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Route" ADD COLUMN     "certificateExpiresAt" TIMESTAMP(3),
ADD COLUMN     "certificateFailedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "NotificationWebhook" ADD COLUMN     "encryptedSigningSecret" TEXT NOT NULL,
ADD COLUMN     "notifyOnAlerts" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "Alert" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "AlertKind" NOT NULL,
    "subjectId" TEXT NOT NULL,
    "subjectName" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "appId" TEXT,
    "computeId" TEXT,
    "openKey" TEXT,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "Alert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AlertDelivery" (
    "id" TEXT NOT NULL,
    "alertId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AlertDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Alert_openKey_key" ON "Alert"("openKey");

-- CreateIndex
CREATE INDEX "Alert_organizationId_resolvedAt_idx" ON "Alert"("organizationId", "resolvedAt");

-- CreateIndex
CREATE INDEX "Alert_kind_resolvedAt_idx" ON "Alert"("kind", "resolvedAt");

-- CreateIndex
CREATE INDEX "Alert_appId_idx" ON "Alert"("appId");

-- CreateIndex
CREATE INDEX "Alert_computeId_idx" ON "Alert"("computeId");

-- CreateIndex
CREATE INDEX "AlertDelivery_sentAt_nextAttemptAt_idx" ON "AlertDelivery"("sentAt", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "AlertDelivery_alertId_event_recipient_key" ON "AlertDelivery"("alertId", "event", "recipient");

-- AddForeignKey
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_alertId_fkey" FOREIGN KEY ("alertId") REFERENCES "Alert"("id") ON DELETE CASCADE ON UPDATE CASCADE;
