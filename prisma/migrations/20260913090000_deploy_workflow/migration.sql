-- Git automation, Railpack root directory and pull request previews on Apps
ALTER TABLE "App" ADD COLUMN "rootDirectory" TEXT,
ADD COLUMN "autoDeploy" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "deployTrigger" TEXT NOT NULL DEFAULT 'PUSH',
ADD COLUMN "watchPaths" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "previewsEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "previewSourceAppId" TEXT,
ADD COLUMN "previewPullRequest" INTEGER;

ALTER TABLE "App" ADD CONSTRAINT "App_previewSourceAppId_fkey" FOREIGN KEY ("previewSourceAppId") REFERENCES "App"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "App_previewSourceAppId_previewPullRequest_key" ON "App"("previewSourceAppId", "previewPullRequest");

-- Shared Environment variables
CREATE TABLE "EnvironmentVariables" (
    "environmentId" TEXT NOT NULL,
    "encryptedEnvVars" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EnvironmentVariables_pkey" PRIMARY KEY ("environmentId")
);

ALTER TABLE "EnvironmentVariables" ADD CONSTRAINT "EnvironmentVariables_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Deployment notifications
CREATE TABLE "NotificationWebhook" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "encryptedUrl" TEXT NOT NULL,
    "notifyOnSuccess" BOOLEAN NOT NULL DEFAULT true,
    "notifyOnFailure" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotificationWebhook_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "NotificationWebhook_organizationId_key" ON "NotificationWebhook"("organizationId");
ALTER TABLE "NotificationWebhook" ADD CONSTRAINT "NotificationWebhook_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
