CREATE TABLE "AppDeployment" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "sequence" BIGSERIAL NOT NULL,
    "encryptedApp" TEXT NOT NULL,
    "gitCommitHash" TEXT,
    "gitCommitMessage" TEXT,
    "buildJobName" TEXT,
    "forceBuild" BOOLEAN NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AppDeployment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AppDeployment_sequence_key" ON "AppDeployment"("sequence");
CREATE INDEX "AppDeployment_appId_sequence_idx" ON "AppDeployment"("appId", "sequence");
CREATE INDEX "AppDeployment_status_idx" ON "AppDeployment"("status");
ALTER TABLE "AppDeployment" ADD CONSTRAINT "AppDeployment_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;
