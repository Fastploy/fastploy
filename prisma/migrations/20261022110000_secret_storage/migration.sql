-- Terminal recordings and health check headers are stored encrypted with FP_ENCRYPTION_KEY, which SQL cannot do.
-- Recordings become base64 text here; the application encrypts the remaining plaintext of both columns when it
-- starts (EncryptionKeyRotationService.encryptFormerPlaintext), before it serves anything.
ALTER TABLE "ServerTerminalSession" ALTER COLUMN "recording" TYPE TEXT USING translate(encode("recording", 'base64'), E'\n', '');
ALTER TABLE "ServerTerminalSession" RENAME COLUMN "recording" TO "encryptedRecording";

ALTER TABLE "App" RENAME COLUMN "healthCheckHttpHeadersJson" TO "encryptedHealthCheckHttpHeadersJson";

-- Old Deployments forget the settings and variables they ran with once a roll back can no longer reach them.
ALTER TABLE "AppDeployment" ALTER COLUMN "encryptedApp" DROP NOT NULL;
