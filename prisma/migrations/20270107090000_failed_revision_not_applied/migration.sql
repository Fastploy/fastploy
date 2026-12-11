-- The revision a Server's last lockdown failed for, kept apart from the one it applied.
ALTER TABLE "ComputeNode" ADD COLUMN "securityFailedRevision" TEXT;
ALTER TABLE "ComputeNode" ADD COLUMN "securityFailedAt" TIMESTAMP(3);

-- A failed lockdown was recorded as applied, so the Server never got it again. It is the failed one, and goes out again.
UPDATE "ComputeNode"
SET "securityFailedRevision" = "securityAppliedRevision",
    "securityFailedAt" = "securityAppliedAt",
    "securityAppliedRevision" = NULL,
    "securityAppliedAt" = NULL
WHERE "securityApplyError" IS NOT NULL;

-- So was a refused workloads or network document: the Server holds the last one it accepted.
UPDATE "ComputeNode" AS server
SET "workloadsAppliedRevision" = (
    SELECT work."revision" FROM "AgentWork" AS work
    WHERE work."serverId" = server."id" AND work."kind" = 'workloads.desired' AND work."state" = 'SUCCEEDED'
    ORDER BY work."finishedAt" DESC LIMIT 1
)
WHERE (
    SELECT work."state" FROM "AgentWork" AS work
    WHERE work."serverId" = server."id" AND work."kind" = 'workloads.desired'
        AND work."revision" = server."workloadsAppliedRevision" AND work."finishedAt" IS NOT NULL
    ORDER BY work."finishedAt" DESC LIMIT 1
) = 'FAILED';

UPDATE "ComputeNode" AS server
SET "netAppliedRevision" = (
    SELECT work."revision" FROM "AgentWork" AS work
    WHERE work."serverId" = server."id" AND work."kind" = 'net.config' AND work."state" = 'SUCCEEDED'
    ORDER BY work."finishedAt" DESC LIMIT 1
)
WHERE (
    SELECT work."state" FROM "AgentWork" AS work
    WHERE work."serverId" = server."id" AND work."kind" = 'net.config'
        AND work."revision" = server."netAppliedRevision" AND work."finishedAt" IS NOT NULL
    ORDER BY work."finishedAt" DESC LIMIT 1
) = 'FAILED';
