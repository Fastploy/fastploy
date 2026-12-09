ALTER TABLE "App" ADD COLUMN "containerEntrypointJson" TEXT,
ADD COLUMN "dockerBuildContext" TEXT,
ADD COLUMN "dockerBuildTarget" TEXT,
ADD COLUMN "encryptedDockerBuildArgs" TEXT,
ADD COLUMN "networkPolicyPeerAppIds" TEXT,
ADD COLUMN "healthCheckCommand" TEXT,
ADD COLUMN "healthCheckStartPeriodSeconds" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "StackMember" ADD COLUMN "managedFields" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "AppVolume" ADD COLUMN "readOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AppPort" ADD COLUMN "protocol" TEXT NOT NULL DEFAULT 'TCP';
DROP INDEX "AppPort_appId_port_key";
CREATE UNIQUE INDEX "AppPort_appId_port_protocol_key" ON "AppPort"("appId", "port", "protocol");
