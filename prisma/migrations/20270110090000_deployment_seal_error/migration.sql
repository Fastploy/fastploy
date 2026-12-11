-- Why a running Deployment's variables could not be sealed to a Server that joined after it was made.
ALTER TABLE "AppDeployment" ADD COLUMN "sealError" TEXT;
