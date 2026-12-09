-- Backfill runtime state for Stacks deployed before lifecycle orchestration existed.
UPDATE "Stack"
SET "lifecycleStatus" = 'RUNNING'
WHERE EXISTS (
    SELECT 1
    FROM "StackDeployment"
    WHERE "StackDeployment"."stackId" = "Stack"."id"
      AND "StackDeployment"."status" = 'DEPLOYED'
)
AND NOT EXISTS (
    SELECT 1
    FROM "StackDeployment"
    WHERE "StackDeployment"."stackId" = "Stack"."id"
      AND "StackDeployment"."status" IN ('PENDING', 'DEPLOYING')
);

UPDATE "Stack"
SET
    "lifecycleStatus" = 'ERROR',
    "lifecycleError" = (
        SELECT "errorMessage"
        FROM "StackDeployment"
        WHERE "StackDeployment"."stackId" = "Stack"."id"
        ORDER BY "createdAt" DESC
        LIMIT 1
    )
WHERE (
    SELECT "status"
    FROM "StackDeployment"
    WHERE "StackDeployment"."stackId" = "Stack"."id"
    ORDER BY "createdAt" DESC
    LIMIT 1
) = 'ERROR';

UPDATE "Stack"
SET "lifecycleStatus" = 'DEPLOYING'
WHERE EXISTS (
    SELECT 1
    FROM "StackDeployment"
    WHERE "StackDeployment"."stackId" = "Stack"."id"
      AND "StackDeployment"."status" IN ('PENDING', 'DEPLOYING')
);
