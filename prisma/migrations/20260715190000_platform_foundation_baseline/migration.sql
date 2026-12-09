-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "account" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "idToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "refreshTokenExpiresAt" TIMESTAMP(3),
    "scope" TEXT,
    "password" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session" (
    "id" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "token" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL,
    "activeOrganizationId" TEXT,

    CONSTRAINT "session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "image" TEXT,
    "twoFactorEnabled" BOOLEAN DEFAULT false,
    "isPlatformAdmin" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RestApiKey" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RestApiKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verification" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "verification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "twoFactor" (
    "id" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "backupCodes" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "verified" BOOLEAN DEFAULT true,
    "failedVerificationCount" INTEGER DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),

    CONSTRAINT "twoFactor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "logo" TEXT,
    "metadata" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3),

    CONSTRAINT "organization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "userGroupId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "member_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expiresAt" TIMESTAMP(3),
    "inviterId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invitation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Compute" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'CONNECTING',
    "topology" TEXT NOT NULL DEFAULT 'STANDARD',
    "agentCredentialHash" TEXT,
    "agentVersion" TEXT,
    "agentEnrolledAt" TIMESTAMP(3),
    "agentLastSeenAt" TIMESTAMP(3),
    "agentRevokedAt" TIMESTAMP(3),
    "publicIpv4" TEXT,
    "registryHost" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Compute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComputeSetting" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComputeRegistrationToken" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "purpose" TEXT NOT NULL DEFAULT 'COMPUTE',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComputeRegistrationToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserGroup" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "canAccessBackups" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoleProjectPermission" (
    "id" TEXT NOT NULL,
    "userGroupId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "createApps" BOOLEAN NOT NULL DEFAULT false,
    "deleteApps" BOOLEAN NOT NULL DEFAULT false,
    "writeApps" BOOLEAN NOT NULL DEFAULT false,
    "readApps" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RoleProjectPermission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoleAppPermission" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    "roleProjectPermissionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RoleAppPermission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Project" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Project_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Environment" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'PRODUCTION',
    "protected" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Environment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "App" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "appType" TEXT NOT NULL DEFAULT 'APP',
    "iconSource" TEXT,
    "projectId" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL DEFAULT 'GIT',
    "buildMethod" TEXT NOT NULL DEFAULT 'RAILPACK',
    "containerImageSource" TEXT,
    "containerRegistryConnectionId" TEXT,
    "containerRegistryUsername" TEXT,
    "encryptedContainerRegistryPassword" TEXT,
    "containerCommand" TEXT,
    "containerArgs" TEXT,
    "securityContextRunAsUser" INTEGER,
    "securityContextRunAsGroup" INTEGER,
    "securityContextFsGroup" INTEGER,
    "securityContextPrivileged" BOOLEAN DEFAULT false,
    "gitUrl" TEXT,
    "gitBranch" TEXT,
    "gitConnectionId" TEXT,
    "githubAppInstallationId" TEXT,
    "githubRepositoryId" TEXT,
    "githubRepositoryOwner" TEXT,
    "githubRepositoryName" TEXT,
    "gitUsername" TEXT,
    "encryptedGitToken" TEXT,
    "dockerfilePath" TEXT NOT NULL DEFAULT './Dockerfile',
    "replicas" INTEGER NOT NULL DEFAULT 1,
    "envVars" TEXT NOT NULL DEFAULT '',
    "autoscalingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "autoscalingMinReplicas" INTEGER NOT NULL DEFAULT 1,
    "autoscalingMaxReplicas" INTEGER NOT NULL DEFAULT 3,
    "autoscalingCpuUtilization" INTEGER NOT NULL DEFAULT 70,
    "availabilityMode" TEXT NOT NULL DEFAULT 'PREFER_SPREADING',
    "memoryReservation" INTEGER,
    "memoryLimit" INTEGER,
    "cpuReservation" INTEGER,
    "cpuLimit" INTEGER,
    "webhookId" TEXT,
    "ingressNetworkPolicy" TEXT NOT NULL DEFAULT 'ALLOW_ALL',
    "egressNetworkPolicy" TEXT NOT NULL DEFAULT 'ALLOW_ALL',
    "useNetworkPolicy" BOOLEAN NOT NULL DEFAULT true,
    "healthChechHttpGetPath" TEXT,
    "healthCheckHttpScheme" TEXT,
    "healthCheckHttpHeadersJson" TEXT,
    "healthCheckHttpPort" INTEGER,
    "healthCheckPeriodSeconds" INTEGER NOT NULL DEFAULT 15,
    "healthCheckTimeoutSeconds" INTEGER NOT NULL DEFAULT 5,
    "healthCheckFailureThreshold" INTEGER NOT NULL DEFAULT 3,
    "healthCheckTcpPort" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "App_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppGitSshKey" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "encryptedPrivateKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppGitSshKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppPort" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "port" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppPort_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppPortExposure" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "port" INTEGER NOT NULL,
    "externalPort" INTEGER NOT NULL,
    "protocol" TEXT NOT NULL DEFAULT 'TCP',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppPortExposure_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppDomain" (
    "id" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "port" INTEGER NOT NULL,
    "useSsl" BOOLEAN NOT NULL DEFAULT true,
    "redirectHttps" BOOLEAN NOT NULL DEFAULT true,
    "appId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppDomain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppVolume" (
    "id" TEXT NOT NULL,
    "containerMountPath" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "accessMode" TEXT NOT NULL DEFAULT 'rwo',
    "storageClassName" TEXT NOT NULL DEFAULT 'longhorn',
    "shareWithOtherApps" BOOLEAN NOT NULL DEFAULT false,
    "sharedVolumeId" TEXT,
    "appId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppVolume_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppFileMount" (
    "id" TEXT NOT NULL,
    "containerMountPath" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppFileMount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Parameter" (
    "name" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Parameter_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "ObjectStorageConnection" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "bucketName" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "usePathStyle" BOOLEAN NOT NULL DEFAULT true,
    "storageClass" TEXT,
    "encryptedAccessKeyId" TEXT NOT NULL,
    "encryptedSecretKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ObjectStorageConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContainerRegistryConnection" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'GENERIC',
    "registryHost" TEXT NOT NULL,
    "username" TEXT,
    "encryptedPassword" TEXT,
    "lastTestedAt" TIMESTAMP(3),
    "lastTestSucceeded" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContainerRegistryConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GitConnection" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'GENERIC',
    "host" TEXT NOT NULL,
    "username" TEXT,
    "encryptedToken" TEXT,
    "lastTestedAt" TIMESTAMP(3),
    "lastTestSucceeded" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GitConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GitHubAppInstallation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "installationId" TEXT NOT NULL,
    "accountLogin" TEXT NOT NULL,
    "accountType" TEXT NOT NULL,
    "repositorySelection" TEXT NOT NULL,
    "permissions" JSONB NOT NULL,
    "suspendedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GitHubAppInstallation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GitHubIntegrationState" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenDigest" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GitHubIntegrationState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GitHubWebhookDelivery" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "deliveryId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "installationId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PROCESSING',
    "errorMessage" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GitHubWebhookDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupPolicy" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "environmentId" TEXT,
    "appId" TEXT,
    "volumeId" TEXT,
    "storageConnectionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "databaseEngine" TEXT,
    "databaseVersion" TEXT,
    "schedule" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "verificationMode" TEXT NOT NULL DEFAULT 'AFTER_BACKUP',
    "verificationSchedule" TEXT,
    "retentionMode" TEXT NOT NULL DEFAULT 'COUNT',
    "retentionCount" INTEGER DEFAULT 14,
    "retentionDays" INTEGER,
    "keepHourly" INTEGER,
    "keepDaily" INTEGER,
    "keepWeekly" INTEGER,
    "keepMonthly" INTEGER,
    "keepYearly" INTEGER,
    "encryptedRecoveryKey" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "activeKey" TEXT,
    "trigger" TEXT NOT NULL DEFAULT 'SCHEDULED',
    "scheduleSlot" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "kubernetesJobName" TEXT,
    "kubernetesNamespace" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "durationMs" INTEGER,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupArtifact" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "objectKey" TEXT,
    "metadataObjectKey" TEXT,
    "providerReference" TEXT,
    "providerUrl" TEXT,
    "sizeBytes" BIGINT,
    "rawSizeBytes" BIGINT,
    "sha256" TEXT,
    "encryptionFormat" TEXT,
    "codec" TEXT,
    "sourceDatabaseName" TEXT,
    "sourceVersion" TEXT,
    "timelineId" TEXT,
    "walStart" TEXT,
    "walEnd" TEXT,
    "parentArtifactId" TEXT,
    "completedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "deletionStatus" TEXT,
    "deletionJobName" TEXT,
    "deletionError" TEXT,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupArtifact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupVerification" (
    "id" TEXT NOT NULL,
    "artifactId" TEXT NOT NULL,
    "activeKey" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "trigger" TEXT NOT NULL DEFAULT 'MANUAL',
    "scheduleSlot" TIMESTAMP(3),
    "kubernetesJobName" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "durationMs" INTEGER,
    "restoredSizeBytes" BIGINT,
    "tableCount" INTEGER,
    "schemaCount" INTEGER,
    "reportJson" JSONB,
    "restoreVerified" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupVerification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RestoreRun" (
    "id" TEXT NOT NULL,
    "activeTargetKey" TEXT,
    "organizationId" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "artifactId" TEXT NOT NULL,
    "preRestoreBackupRunId" TEXT,
    "preRestoreArtifactId" TEXT,
    "targetEnvironmentId" TEXT,
    "targetAppId" TEXT,
    "targetVolumeId" TEXT,
    "recoveryMode" TEXT NOT NULL DEFAULT 'RECOVERY_POINT',
    "recoveryTargetTime" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "kubernetesJobName" TEXT,
    "kubernetesNamespace" TEXT,
    "originalProviderReference" TEXT,
    "replacementProviderReference" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "durationMs" INTEGER,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RestoreRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppBasicAuth" (
    "id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "encryptedPassword" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppBasicAuth_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "account_userId_idx" ON "account"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "session_token_key" ON "session"("token");

-- CreateIndex
CREATE INDEX "session_userId_idx" ON "session"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "user_email_key" ON "user"("email");

-- CreateIndex
CREATE UNIQUE INDEX "RestApiKey_keyHash_key" ON "RestApiKey"("keyHash");

-- CreateIndex
CREATE INDEX "RestApiKey_organizationId_idx" ON "RestApiKey"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "RestApiKey_userId_organizationId_name_key" ON "RestApiKey"("userId", "organizationId", "name");

-- CreateIndex
CREATE INDEX "verification_identifier_idx" ON "verification"("identifier");

-- CreateIndex
CREATE INDEX "twoFactor_secret_idx" ON "twoFactor"("secret");

-- CreateIndex
CREATE INDEX "twoFactor_userId_idx" ON "twoFactor"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "organization_slug_key" ON "organization"("slug");

-- CreateIndex
CREATE INDEX "member_userId_idx" ON "member"("userId");

-- CreateIndex
CREATE INDEX "member_userGroupId_idx" ON "member"("userGroupId");

-- CreateIndex
CREATE UNIQUE INDEX "member_organizationId_userId_key" ON "member"("organizationId", "userId");

-- CreateIndex
CREATE INDEX "invitation_organizationId_idx" ON "invitation"("organizationId");

-- CreateIndex
CREATE INDEX "invitation_email_idx" ON "invitation"("email");

-- CreateIndex
CREATE INDEX "invitation_inviterId_idx" ON "invitation"("inviterId");

-- CreateIndex
CREATE UNIQUE INDEX "Compute_agentCredentialHash_key" ON "Compute"("agentCredentialHash");

-- CreateIndex
CREATE INDEX "Compute_organizationId_idx" ON "Compute"("organizationId");

-- CreateIndex
CREATE INDEX "Compute_status_idx" ON "Compute"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Compute_organizationId_name_key" ON "Compute"("organizationId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeSetting_computeId_name_key" ON "ComputeSetting"("computeId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeRegistrationToken_tokenHash_key" ON "ComputeRegistrationToken"("tokenHash");

-- CreateIndex
CREATE INDEX "ComputeRegistrationToken_computeId_purpose_idx" ON "ComputeRegistrationToken"("computeId", "purpose");

-- CreateIndex
CREATE INDEX "UserGroup_organizationId_idx" ON "UserGroup"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "UserGroup_organizationId_name_key" ON "UserGroup"("organizationId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "RoleProjectPermission_userGroupId_projectId_key" ON "RoleProjectPermission"("userGroupId", "projectId");

-- CreateIndex
CREATE UNIQUE INDEX "RoleAppPermission_roleProjectPermissionId_appId_key" ON "RoleAppPermission"("roleProjectPermissionId", "appId");

-- CreateIndex
CREATE INDEX "Project_organizationId_idx" ON "Project"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "Project_organizationId_name_key" ON "Project"("organizationId", "name");

-- CreateIndex
CREATE INDEX "Environment_organizationId_idx" ON "Environment"("organizationId");

-- CreateIndex
CREATE INDEX "Environment_computeId_idx" ON "Environment"("computeId");

-- CreateIndex
CREATE INDEX "Environment_projectId_idx" ON "Environment"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "Environment_projectId_slug_key" ON "Environment"("projectId", "slug");

-- CreateIndex
CREATE INDEX "App_containerRegistryConnectionId_idx" ON "App"("containerRegistryConnectionId");

-- CreateIndex
CREATE INDEX "App_gitConnectionId_idx" ON "App"("gitConnectionId");

-- CreateIndex
CREATE INDEX "App_githubAppInstallationId_idx" ON "App"("githubAppInstallationId");

-- CreateIndex
CREATE INDEX "App_githubRepositoryOwner_githubRepositoryName_gitBranch_idx" ON "App"("githubRepositoryOwner", "githubRepositoryName", "gitBranch");

-- CreateIndex
CREATE INDEX "App_projectId_idx" ON "App"("projectId");

-- CreateIndex
CREATE INDEX "App_environmentId_idx" ON "App"("environmentId");

-- CreateIndex
CREATE UNIQUE INDEX "App_environmentId_name_key" ON "App"("environmentId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "AppGitSshKey_appId_key" ON "AppGitSshKey"("appId");

-- CreateIndex
CREATE UNIQUE INDEX "AppPort_appId_port_key" ON "AppPort"("appId", "port");

-- CreateIndex
CREATE INDEX "AppPortExposure_appId_idx" ON "AppPortExposure"("appId");

-- CreateIndex
CREATE UNIQUE INDEX "AppPortExposure_computeId_externalPort_key" ON "AppPortExposure"("computeId", "externalPort");

-- CreateIndex
CREATE UNIQUE INDEX "AppDomain_hostname_key" ON "AppDomain"("hostname");

-- CreateIndex
CREATE UNIQUE INDEX "AppVolume_appId_containerMountPath_key" ON "AppVolume"("appId", "containerMountPath");

-- CreateIndex
CREATE UNIQUE INDEX "AppFileMount_appId_containerMountPath_key" ON "AppFileMount"("appId", "containerMountPath");

-- CreateIndex
CREATE INDEX "ObjectStorageConnection_organizationId_idx" ON "ObjectStorageConnection"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "ObjectStorageConnection_organizationId_name_key" ON "ObjectStorageConnection"("organizationId", "name");

-- CreateIndex
CREATE INDEX "ContainerRegistryConnection_organizationId_idx" ON "ContainerRegistryConnection"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "ContainerRegistryConnection_organizationId_name_key" ON "ContainerRegistryConnection"("organizationId", "name");

-- CreateIndex
CREATE INDEX "GitConnection_organizationId_idx" ON "GitConnection"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "GitConnection_organizationId_name_key" ON "GitConnection"("organizationId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "GitHubAppInstallation_installationId_key" ON "GitHubAppInstallation"("installationId");

-- CreateIndex
CREATE INDEX "GitHubAppInstallation_organizationId_idx" ON "GitHubAppInstallation"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "GitHubIntegrationState_tokenDigest_key" ON "GitHubIntegrationState"("tokenDigest");

-- CreateIndex
CREATE INDEX "GitHubIntegrationState_organizationId_idx" ON "GitHubIntegrationState"("organizationId");

-- CreateIndex
CREATE INDEX "GitHubIntegrationState_userId_idx" ON "GitHubIntegrationState"("userId");

-- CreateIndex
CREATE INDEX "GitHubIntegrationState_expiresAt_idx" ON "GitHubIntegrationState"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "GitHubWebhookDelivery_deliveryId_key" ON "GitHubWebhookDelivery"("deliveryId");

-- CreateIndex
CREATE INDEX "GitHubWebhookDelivery_organizationId_idx" ON "GitHubWebhookDelivery"("organizationId");

-- CreateIndex
CREATE INDEX "GitHubWebhookDelivery_installationId_idx" ON "GitHubWebhookDelivery"("installationId");

-- CreateIndex
CREATE INDEX "GitHubWebhookDelivery_status_idx" ON "GitHubWebhookDelivery"("status");

-- CreateIndex
CREATE INDEX "BackupPolicy_organizationId_idx" ON "BackupPolicy"("organizationId");

-- CreateIndex
CREATE INDEX "BackupPolicy_computeId_idx" ON "BackupPolicy"("computeId");

-- CreateIndex
CREATE INDEX "BackupPolicy_environmentId_idx" ON "BackupPolicy"("environmentId");

-- CreateIndex
CREATE INDEX "BackupPolicy_appId_idx" ON "BackupPolicy"("appId");

-- CreateIndex
CREATE INDEX "BackupPolicy_volumeId_idx" ON "BackupPolicy"("volumeId");

-- CreateIndex
CREATE INDEX "BackupPolicy_storageConnectionId_idx" ON "BackupPolicy"("storageConnectionId");

-- CreateIndex
CREATE INDEX "BackupPolicy_enabled_idx" ON "BackupPolicy"("enabled");

-- CreateIndex
CREATE INDEX "BackupPolicy_deletedAt_idx" ON "BackupPolicy"("deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "BackupRun_activeKey_key" ON "BackupRun"("activeKey");

-- CreateIndex
CREATE INDEX "BackupRun_organizationId_idx" ON "BackupRun"("organizationId");

-- CreateIndex
CREATE INDEX "BackupRun_computeId_idx" ON "BackupRun"("computeId");

-- CreateIndex
CREATE INDEX "BackupRun_policyId_createdAt_idx" ON "BackupRun"("policyId", "createdAt");

-- CreateIndex
CREATE INDEX "BackupRun_status_idx" ON "BackupRun"("status");

-- CreateIndex
CREATE UNIQUE INDEX "BackupRun_policyId_scheduleSlot_key" ON "BackupRun"("policyId", "scheduleSlot");

-- CreateIndex
CREATE UNIQUE INDEX "BackupArtifact_runId_key" ON "BackupArtifact"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "BackupArtifact_providerReference_key" ON "BackupArtifact"("providerReference");

-- CreateIndex
CREATE INDEX "BackupArtifact_kind_idx" ON "BackupArtifact"("kind");

-- CreateIndex
CREATE INDEX "BackupArtifact_parentArtifactId_idx" ON "BackupArtifact"("parentArtifactId");

-- CreateIndex
CREATE INDEX "BackupArtifact_completedAt_idx" ON "BackupArtifact"("completedAt");

-- CreateIndex
CREATE INDEX "BackupArtifact_deletionStatus_idx" ON "BackupArtifact"("deletionStatus");

-- CreateIndex
CREATE INDEX "BackupArtifact_deletedAt_idx" ON "BackupArtifact"("deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "BackupVerification_activeKey_key" ON "BackupVerification"("activeKey");

-- CreateIndex
CREATE INDEX "BackupVerification_artifactId_createdAt_idx" ON "BackupVerification"("artifactId", "createdAt");

-- CreateIndex
CREATE INDEX "BackupVerification_status_idx" ON "BackupVerification"("status");

-- CreateIndex
CREATE UNIQUE INDEX "BackupVerification_artifactId_scheduleSlot_key" ON "BackupVerification"("artifactId", "scheduleSlot");

-- CreateIndex
CREATE UNIQUE INDEX "RestoreRun_activeTargetKey_key" ON "RestoreRun"("activeTargetKey");

-- CreateIndex
CREATE UNIQUE INDEX "RestoreRun_preRestoreBackupRunId_key" ON "RestoreRun"("preRestoreBackupRunId");

-- CreateIndex
CREATE INDEX "RestoreRun_organizationId_idx" ON "RestoreRun"("organizationId");

-- CreateIndex
CREATE INDEX "RestoreRun_computeId_idx" ON "RestoreRun"("computeId");

-- CreateIndex
CREATE INDEX "RestoreRun_artifactId_createdAt_idx" ON "RestoreRun"("artifactId", "createdAt");

-- CreateIndex
CREATE INDEX "RestoreRun_preRestoreArtifactId_idx" ON "RestoreRun"("preRestoreArtifactId");

-- CreateIndex
CREATE INDEX "RestoreRun_targetEnvironmentId_idx" ON "RestoreRun"("targetEnvironmentId");

-- CreateIndex
CREATE INDEX "RestoreRun_targetAppId_idx" ON "RestoreRun"("targetAppId");

-- CreateIndex
CREATE INDEX "RestoreRun_targetVolumeId_idx" ON "RestoreRun"("targetVolumeId");

-- CreateIndex
CREATE INDEX "RestoreRun_status_idx" ON "RestoreRun"("status");

-- AddForeignKey
ALTER TABLE "account" ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session" ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestApiKey" ADD CONSTRAINT "RestApiKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestApiKey" ADD CONSTRAINT "RestApiKey_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "twoFactor" ADD CONSTRAINT "twoFactor_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member" ADD CONSTRAINT "member_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member" ADD CONSTRAINT "member_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member" ADD CONSTRAINT "member_userGroupId_fkey" FOREIGN KEY ("userGroupId") REFERENCES "UserGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_inviterId_fkey" FOREIGN KEY ("inviterId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Compute" ADD CONSTRAINT "Compute_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeSetting" ADD CONSTRAINT "ComputeSetting_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeRegistrationToken" ADD CONSTRAINT "ComputeRegistrationToken_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserGroup" ADD CONSTRAINT "UserGroup_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleProjectPermission" ADD CONSTRAINT "RoleProjectPermission_userGroupId_fkey" FOREIGN KEY ("userGroupId") REFERENCES "UserGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleProjectPermission" ADD CONSTRAINT "RoleProjectPermission_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleAppPermission" ADD CONSTRAINT "RoleAppPermission_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleAppPermission" ADD CONSTRAINT "RoleAppPermission_roleProjectPermissionId_fkey" FOREIGN KEY ("roleProjectPermissionId") REFERENCES "RoleProjectPermission"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Project" ADD CONSTRAINT "Project_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Environment" ADD CONSTRAINT "Environment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Environment" ADD CONSTRAINT "Environment_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Environment" ADD CONSTRAINT "Environment_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "App" ADD CONSTRAINT "App_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "App" ADD CONSTRAINT "App_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "App" ADD CONSTRAINT "App_containerRegistryConnectionId_fkey" FOREIGN KEY ("containerRegistryConnectionId") REFERENCES "ContainerRegistryConnection"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "App" ADD CONSTRAINT "App_gitConnectionId_fkey" FOREIGN KEY ("gitConnectionId") REFERENCES "GitConnection"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "App" ADD CONSTRAINT "App_githubAppInstallationId_fkey" FOREIGN KEY ("githubAppInstallationId") REFERENCES "GitHubAppInstallation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppGitSshKey" ADD CONSTRAINT "AppGitSshKey_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppPort" ADD CONSTRAINT "AppPort_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppPortExposure" ADD CONSTRAINT "AppPortExposure_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppPortExposure" ADD CONSTRAINT "AppPortExposure_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppDomain" ADD CONSTRAINT "AppDomain_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppVolume" ADD CONSTRAINT "AppVolume_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppVolume" ADD CONSTRAINT "AppVolume_sharedVolumeId_fkey" FOREIGN KEY ("sharedVolumeId") REFERENCES "AppVolume"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppFileMount" ADD CONSTRAINT "AppFileMount_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ObjectStorageConnection" ADD CONSTRAINT "ObjectStorageConnection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContainerRegistryConnection" ADD CONSTRAINT "ContainerRegistryConnection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitConnection" ADD CONSTRAINT "GitConnection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubAppInstallation" ADD CONSTRAINT "GitHubAppInstallation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubIntegrationState" ADD CONSTRAINT "GitHubIntegrationState_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubIntegrationState" ADD CONSTRAINT "GitHubIntegrationState_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubWebhookDelivery" ADD CONSTRAINT "GitHubWebhookDelivery_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_volumeId_fkey" FOREIGN KEY ("volumeId") REFERENCES "AppVolume"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupPolicy" ADD CONSTRAINT "BackupPolicy_storageConnectionId_fkey" FOREIGN KEY ("storageConnectionId") REFERENCES "ObjectStorageConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRun" ADD CONSTRAINT "BackupRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRun" ADD CONSTRAINT "BackupRun_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupRun" ADD CONSTRAINT "BackupRun_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "BackupPolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupArtifact" ADD CONSTRAINT "BackupArtifact_runId_fkey" FOREIGN KEY ("runId") REFERENCES "BackupRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupArtifact" ADD CONSTRAINT "BackupArtifact_parentArtifactId_fkey" FOREIGN KEY ("parentArtifactId") REFERENCES "BackupArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BackupVerification" ADD CONSTRAINT "BackupVerification_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "BackupArtifact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "BackupArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_preRestoreBackupRunId_fkey" FOREIGN KEY ("preRestoreBackupRunId") REFERENCES "BackupRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_preRestoreArtifactId_fkey" FOREIGN KEY ("preRestoreArtifactId") REFERENCES "BackupArtifact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_targetEnvironmentId_fkey" FOREIGN KEY ("targetEnvironmentId") REFERENCES "Environment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_targetAppId_fkey" FOREIGN KEY ("targetAppId") REFERENCES "App"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestoreRun" ADD CONSTRAINT "RestoreRun_targetVolumeId_fkey" FOREIGN KEY ("targetVolumeId") REFERENCES "AppVolume"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppBasicAuth" ADD CONSTRAINT "AppBasicAuth_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;
