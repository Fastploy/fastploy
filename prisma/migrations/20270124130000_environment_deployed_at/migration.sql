-- An Environment holds data once something of an App in it reached a Server: a Deployment that rolled out (running,
-- rolling out, or failed while rolling out, which a failed restart leaves too) or a Volume placed on a Server.
-- Protection stays as people set it, except on Environments without Apps, which have nothing to lose.
-- Environment Previews never record it.
ALTER TABLE "Environment" ADD COLUMN "deployedAt" TIMESTAMP(3);

UPDATE "Environment" AS environment
SET "deployedAt" = held."at"
FROM (
    SELECT app."environmentId", MIN(reached."at") AS "at"
    FROM "App" AS app
    JOIN (
        SELECT deployment."appId", deployment."createdAt" AS "at"
        FROM "AppDeployment" AS deployment
        WHERE deployment."status" IN ('APPLIED', 'DEPLOYING')
            OR (deployment."status" = 'ERROR' AND deployment."failedStage" = 'ROLLOUT')
        UNION ALL
        SELECT volume."appId", volume."createdAt" AS "at"
        FROM "AppVolume" AS volume
        WHERE volume."serverId" IS NOT NULL
    ) AS reached ON reached."appId" = app."id"
    GROUP BY app."environmentId"
) AS held
WHERE environment."id" = held."environmentId" AND environment."type" <> 'PREVIEW';

UPDATE "Environment" AS environment
SET "protected" = false
WHERE NOT EXISTS (SELECT 1 FROM "App" AS app WHERE app."environmentId" = environment."id");
