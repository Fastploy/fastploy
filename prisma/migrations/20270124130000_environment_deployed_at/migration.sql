-- An Environment's deletion protection turns on when an App in it first deploys successfully, and stays off while
-- nothing ran there. Environments that ran something keep it on; Environment Previews never take it.
ALTER TABLE "Environment" ADD COLUMN "deployedAt" TIMESTAMP(3);

UPDATE "Environment" AS environment
SET "deployedAt" = first_deployment."at", "protected" = true
FROM (
    SELECT app."environmentId", MIN(deployment."createdAt") AS "at"
    FROM "AppDeployment" AS deployment
    JOIN "App" AS app ON app."id" = deployment."appId"
    WHERE deployment."status" = 'APPLIED'
    GROUP BY app."environmentId"
) AS first_deployment
WHERE environment."id" = first_deployment."environmentId" AND environment."type" <> 'PREVIEW';

UPDATE "Environment" SET "protected" = false WHERE "deployedAt" IS NULL;
