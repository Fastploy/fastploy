-- AlterTable
ALTER TABLE "AppVolume" ADD COLUMN "stackVolumeName" TEXT;

-- CreateTable
CREATE TABLE "Stack" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL DEFAULT 'INLINE',
    "githubAppInstallationId" TEXT,
    "githubRepositoryId" TEXT,
    "githubRepositoryOwner" TEXT,
    "githubRepositoryName" TEXT,
    "gitBranch" TEXT,
    "composePath" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Stack_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StackDraft" (
    "id" TEXT NOT NULL,
    "stackId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'INVALID',
    "encryptedSourceYaml" TEXT NOT NULL,
    "encryptedEnvFile" TEXT NOT NULL,
    "encryptedSpec" TEXT NOT NULL,
    "issuesJson" JSONB NOT NULL,
    "sourceCommitSha" TEXT,
    "sourceContentHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StackDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StackMember" (
    "id" TEXT NOT NULL,
    "stackId" TEXT NOT NULL,
    "serviceName" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StackMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StackRelease" (
    "id" TEXT NOT NULL,
    "stackId" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "encryptedSourceYaml" TEXT NOT NULL,
    "encryptedEnvFile" TEXT NOT NULL,
    "encryptedSpec" TEXT NOT NULL,
    "sourceCommitSha" TEXT,
    "sourceContentHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StackRelease_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StackDeployment" (
    "id" TEXT NOT NULL,
    "stackId" TEXT NOT NULL,
    "releaseId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "trigger" TEXT NOT NULL DEFAULT 'MANUAL',
    "errorMessage" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StackDeployment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StackDeploymentApp" (
    "id" TEXT NOT NULL,
    "stackDeploymentId" TEXT NOT NULL,
    "stackMemberId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "errorMessage" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StackDeploymentApp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Stack_organizationId_idx" ON "Stack"("organizationId");

-- CreateIndex
CREATE INDEX "AppVolume_stackVolumeName_idx" ON "AppVolume"("stackVolumeName");

-- CreateIndex
CREATE INDEX "Stack_projectId_idx" ON "Stack"("projectId");

-- CreateIndex
CREATE INDEX "Stack_environmentId_idx" ON "Stack"("environmentId");

-- CreateIndex
CREATE INDEX "Stack_githubAppInstallationId_idx" ON "Stack"("githubAppInstallationId");

-- CreateIndex
CREATE INDEX "Stack_githubRepositoryOwner_githubRepositoryName_gitBranch_idx" ON "Stack"("githubRepositoryOwner", "githubRepositoryName", "gitBranch");

-- CreateIndex
CREATE UNIQUE INDEX "Stack_environmentId_name_key" ON "Stack"("environmentId", "name");

-- CreateIndex
CREATE INDEX "StackDraft_stackId_createdAt_idx" ON "StackDraft"("stackId", "createdAt");

-- CreateIndex
CREATE INDEX "StackMember_appId_idx" ON "StackMember"("appId");

-- CreateIndex
CREATE UNIQUE INDEX "StackMember_stackId_serviceName_key" ON "StackMember"("stackId", "serviceName");

-- CreateIndex
CREATE UNIQUE INDEX "StackMember_stackId_appId_key" ON "StackMember"("stackId", "appId");

-- CreateIndex
CREATE INDEX "StackRelease_draftId_idx" ON "StackRelease"("draftId");

-- CreateIndex
CREATE UNIQUE INDEX "StackRelease_stackId_version_key" ON "StackRelease"("stackId", "version");

-- CreateIndex
CREATE INDEX "StackDeployment_stackId_createdAt_idx" ON "StackDeployment"("stackId", "createdAt");

-- CreateIndex
CREATE INDEX "StackDeployment_status_idx" ON "StackDeployment"("status");

-- CreateIndex
CREATE UNIQUE INDEX "StackDeploymentApp_deploymentId_key" ON "StackDeploymentApp"("deploymentId");

-- CreateIndex
CREATE INDEX "StackDeploymentApp_appId_idx" ON "StackDeploymentApp"("appId");

-- CreateIndex
CREATE INDEX "StackDeploymentApp_status_idx" ON "StackDeploymentApp"("status");

-- CreateIndex
CREATE UNIQUE INDEX "StackDeploymentApp_stackDeploymentId_stackMemberId_key" ON "StackDeploymentApp"("stackDeploymentId", "stackMemberId");

-- AddForeignKey
ALTER TABLE "Stack" ADD CONSTRAINT "Stack_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Stack" ADD CONSTRAINT "Stack_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Stack" ADD CONSTRAINT "Stack_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Stack" ADD CONSTRAINT "Stack_githubAppInstallationId_fkey" FOREIGN KEY ("githubAppInstallationId") REFERENCES "GitHubAppInstallation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackDraft" ADD CONSTRAINT "StackDraft_stackId_fkey" FOREIGN KEY ("stackId") REFERENCES "Stack"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackMember" ADD CONSTRAINT "StackMember_stackId_fkey" FOREIGN KEY ("stackId") REFERENCES "Stack"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackMember" ADD CONSTRAINT "StackMember_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackRelease" ADD CONSTRAINT "StackRelease_stackId_fkey" FOREIGN KEY ("stackId") REFERENCES "Stack"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackRelease" ADD CONSTRAINT "StackRelease_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "StackDraft"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackDeployment" ADD CONSTRAINT "StackDeployment_stackId_fkey" FOREIGN KEY ("stackId") REFERENCES "Stack"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackDeployment" ADD CONSTRAINT "StackDeployment_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "StackRelease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackDeploymentApp" ADD CONSTRAINT "StackDeploymentApp_stackDeploymentId_fkey" FOREIGN KEY ("stackDeploymentId") REFERENCES "StackDeployment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackDeploymentApp" ADD CONSTRAINT "StackDeploymentApp_stackMemberId_fkey" FOREIGN KEY ("stackMemberId") REFERENCES "StackMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StackDeploymentApp" ADD CONSTRAINT "StackDeploymentApp_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;
