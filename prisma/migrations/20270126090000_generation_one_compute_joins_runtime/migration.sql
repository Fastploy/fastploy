-- A generation 1 Compute joins the runtime (ADR 0034, decisions 22 and 23). Its Servers were wiped, so their rows go,
-- with the Alerts still open about them. The Compute then takes Servers as a new one does and keeps its Environments,
-- Apps, Domains, Backup schedules and Backups; its Apps deploy onto the Servers that join it.
UPDATE "Alert" SET "resolvedAt" = CURRENT_TIMESTAMP
WHERE "resolvedAt" IS NULL AND "subjectId" IN (SELECT "id" FROM "ComputeNode" WHERE "generation" = 1);

DELETE FROM "ComputeNode" WHERE "generation" = 1;

UPDATE "Compute"
SET "generation" = 2,
    "status" = 'CONNECTING',
    "agentCredentialHash" = NULL,
    "agentVersion" = NULL,
    "agentEnrolledAt" = NULL,
    "agentLastSeenAt" = NULL,
    "agentRevokedAt" = NULL,
    "registryHost" = NULL,
    "privateNetworkCidr" = NULL
WHERE "generation" = 1;
