-- What started each Deployment and who, and who cancelled it. A roll back is the trigger "rollback" now.
ALTER TABLE "AppDeployment" ADD COLUMN "trigger" TEXT NOT NULL DEFAULT 'deploy',
ADD COLUMN "triggeredBy" TEXT,
ADD COLUMN "cancelledBy" TEXT;

UPDATE "AppDeployment" SET "trigger" = 'rollback' WHERE "rollback";

ALTER TABLE "AppDeployment" ALTER COLUMN "trigger" DROP DEFAULT,
DROP COLUMN "rollback";
