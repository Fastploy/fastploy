-- CreateTable
CREATE TABLE "CliDeviceAuthorization" (
    "id" TEXT NOT NULL,
    "deviceCodeHash" TEXT NOT NULL,
    "userCode" TEXT NOT NULL,
    "deviceName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "userId" TEXT,
    "organizationId" TEXT,
    "role" TEXT NOT NULL DEFAULT 'FULL',
    "projectIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastPolledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CliDeviceAuthorization_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CliDeviceAuthorization_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'DENIED')),
    CONSTRAINT "CliDeviceAuthorization_role_check" CHECK ("role" IN ('FULL', 'DEPLOY', 'READ'))
);

-- CreateTable
CREATE TABLE "VariableRequest" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "appId" TEXT,
    "environmentId" TEXT NOT NULL,
    "preview" BOOLEAN NOT NULL DEFAULT false,
    "names" TEXT[],
    "note" TEXT,
    "requestedByUserId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VariableRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CliDeviceAuthorization_deviceCodeHash_key" ON "CliDeviceAuthorization"("deviceCodeHash");

-- CreateIndex
CREATE UNIQUE INDEX "CliDeviceAuthorization_userCode_key" ON "CliDeviceAuthorization"("userCode");

-- CreateIndex
CREATE INDEX "CliDeviceAuthorization_expiresAt_idx" ON "CliDeviceAuthorization"("expiresAt");

-- CreateIndex
CREATE INDEX "VariableRequest_organizationId_idx" ON "VariableRequest"("organizationId");

-- CreateIndex
CREATE INDEX "VariableRequest_appId_idx" ON "VariableRequest"("appId");

-- CreateIndex
CREATE INDEX "VariableRequest_environmentId_idx" ON "VariableRequest"("environmentId");

-- AddForeignKey
ALTER TABLE "CliDeviceAuthorization" ADD CONSTRAINT "CliDeviceAuthorization_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CliDeviceAuthorization" ADD CONSTRAINT "CliDeviceAuthorization_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VariableRequest" ADD CONSTRAINT "VariableRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VariableRequest" ADD CONSTRAINT "VariableRequest_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VariableRequest" ADD CONSTRAINT "VariableRequest_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VariableRequest" ADD CONSTRAINT "VariableRequest_requestedByUserId_fkey" FOREIGN KEY ("requestedByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
