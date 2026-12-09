-- An Organization gets any number of named webhooks, each with the events it sends and the Environments
-- whose Deployment results it receives. The existing webhook keeps its id, URL and signing secret, and its
-- switches become events; a rollback, which was reported as a success, follows the success switch.
DROP INDEX "NotificationWebhook_organizationId_key";
CREATE INDEX "NotificationWebhook_organizationId_idx" ON "NotificationWebhook"("organizationId");

ALTER TABLE "NotificationWebhook"
    ADD COLUMN "name" TEXT NOT NULL DEFAULT 'Webhook',
    ADD COLUMN "events" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "environmentIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "NotificationWebhook" SET "events" = array_remove(ARRAY[
    CASE WHEN "notifyOnSuccess" THEN 'deployment.succeeded' END,
    CASE WHEN "notifyOnFailure" THEN 'deployment.failed' END,
    CASE WHEN "notifyOnSuccess" THEN 'deployment.rolled_back' END,
    CASE WHEN "notifyOnAlerts" THEN 'alerts' END
], NULL);

ALTER TABLE "NotificationWebhook"
    ALTER COLUMN "name" DROP DEFAULT,
    ALTER COLUMN "events" DROP DEFAULT,
    DROP COLUMN "notifyOnSuccess",
    DROP COLUMN "notifyOnFailure",
    DROP COLUMN "notifyOnAlerts";

-- Alert deliveries name the webhook they go to.
UPDATE "AlertDelivery" AS delivery SET "recipient" = 'webhook:' || webhook."id"
FROM "Alert" AS alert, "NotificationWebhook" AS webhook
WHERE delivery."recipient" = 'webhook'
  AND alert."id" = delivery."alertId"
  AND webhook."organizationId" = alert."organizationId";
DELETE FROM "AlertDelivery" WHERE "recipient" = 'webhook';

-- A rollback Deployment says so, for the deployment.rolled_back event.
ALTER TABLE "AppDeployment" ADD COLUMN "rollback" BOOLEAN NOT NULL DEFAULT false;
