-- Railway-style names: an App's hostnames are its domains (AppDomain), its TCP/UDP ports its public ports
-- (AppPublicPort), its Scheduled jobs its Cron jobs (AppCronJob), its Deploy Webhook its Deploy hook, and a public
-- database's built-in hostname its generated domain. Every row keeps its data: tables, columns, keys and indexes are
-- renamed in place.

-- Route -> AppDomain
ALTER TABLE "Route" RENAME TO "AppDomain";
ALTER TABLE "AppDomain" RENAME CONSTRAINT "Route_pkey" TO "AppDomain_pkey";
ALTER TABLE "AppDomain" RENAME CONSTRAINT "Route_status_check" TO "AppDomain_status_check";
ALTER TABLE "AppDomain" RENAME CONSTRAINT "Route_pathPrefix_check" TO "AppDomain_pathPrefix_check";
ALTER TABLE "AppDomain" RENAME CONSTRAINT "Route_appId_fkey" TO "AppDomain_appId_fkey";
ALTER TABLE "AppDomain" RENAME CONSTRAINT "Route_domainId_fkey" TO "AppDomain_domainId_fkey";
ALTER INDEX "Route_hostname_pathPrefix_key" RENAME TO "AppDomain_hostname_pathPrefix_key";
ALTER INDEX "Route_appId_idx" RENAME TO "AppDomain_appId_idx";
ALTER INDEX "Route_domainId_idx" RENAME TO "AppDomain_domainId_idx";
ALTER INDEX "Route_status_lastCheckedAt_idx" RENAME TO "AppDomain_status_lastCheckedAt_idx";

-- AppPortExposure -> AppPublicPort
ALTER TABLE "AppPortExposure" RENAME TO "AppPublicPort";
ALTER TABLE "AppPublicPort" RENAME CONSTRAINT "AppPortExposure_pkey" TO "AppPublicPort_pkey";
ALTER TABLE "AppPublicPort" RENAME CONSTRAINT "AppPortExposure_appId_fkey" TO "AppPublicPort_appId_fkey";
ALTER TABLE "AppPublicPort" RENAME CONSTRAINT "AppPortExposure_computeId_fkey" TO "AppPublicPort_computeId_fkey";
ALTER INDEX "AppPortExposure_appId_idx" RENAME TO "AppPublicPort_appId_idx";
ALTER INDEX "AppPortExposure_computeId_publicPort_protocol_key" RENAME TO "AppPublicPort_computeId_publicPort_protocol_key";

-- AppScheduledJob -> AppCronJob, and the runs that name one
ALTER TABLE "AppScheduledJob" RENAME TO "AppCronJob";
ALTER TABLE "AppCronJob" RENAME CONSTRAINT "AppScheduledJob_pkey" TO "AppCronJob_pkey";
ALTER TABLE "AppCronJob" RENAME CONSTRAINT "AppScheduledJob_appId_fkey" TO "AppCronJob_appId_fkey";
ALTER INDEX "AppScheduledJob_appId_name_key" RENAME TO "AppCronJob_appId_name_key";

ALTER TABLE "AppJobRun" RENAME COLUMN "scheduledJobId" TO "cronJobId";
ALTER TABLE "AppJobRun" RENAME COLUMN "scheduledJobName" TO "cronJobName";
ALTER TABLE "AppJobRun" RENAME CONSTRAINT "AppJobRun_scheduledJobId_fkey" TO "AppJobRun_cronJobId_fkey";
ALTER INDEX "AppJobRun_scheduledJobId_startedAt_idx" RENAME TO "AppJobRun_cronJobId_startedAt_idx";

ALTER TYPE "AlertKind" RENAME VALUE 'SCHEDULED_JOB_FAILED' TO 'CRON_JOB_FAILED';

-- App: the Deploy hook and a public database's generated domain
ALTER TABLE "App" RENAME COLUMN "webhookIdHash" TO "deployHookIdHash";
ALTER INDEX "App_webhookIdHash_key" RENAME TO "App_deployHookIdHash_key";
ALTER TABLE "App" RENAME COLUMN "publicHostname" TO "publicDomain";
ALTER INDEX "App_publicHostname_key" RENAME TO "App_publicDomain_key";

-- The settings a fastploy.yaml manages are stored by name.
UPDATE "StackMember"
SET "managedFields" = replace(replace(replace("managedFields",
    '"routes"', '"domains"'),
    '"appPortExposures"', '"publicPorts"'),
    '"scheduledJobs"', '"cronJobs"')
WHERE "managedFields" ~ '"(routes|appPortExposures|scheduledJobs)"';

-- Deployments a Deploy hook started.
UPDATE "AppDeployment" SET "trigger" = 'deploy-hook' WHERE "trigger" = 'webhook';
