import { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { KEPT_SNAPSHOTS, OPEN_DEPLOYMENTS } from "../deployments/app-deployment.service";

/** Work that began before the pass has written the rows that name what it uses by then. */
const SETTLED_MS = 24 * 60 * 60 * 1000;

/**
 * Deployments nothing runs, places or starts again. A rollback to one, while it keeps its settings, makes a Deployment
 * of its own from them, sealed anew; the App's newest that Roll back lists stay all the same. A Deployment stays
 * APPLIED once a later one replaced it, so only the App's newest APPLIED one counts as running. An App's commands,
 * Cron jobs, restores and next start use the Deployment of its newest accepted rollout; a task names its bundle only
 * in its payload, so an App with an open one keeps all of its bundles.
 */
const unusedDeployments = (settledBefore: Date) => Prisma.sql`
    SELECT deployment."id" FROM "AppDeployment" AS deployment
    WHERE deployment."status" NOT IN (${Prisma.join(OPEN_DEPLOYMENTS)})
        AND (deployment."encryptedApp" IS NULL OR (
            SELECT count(*) FROM "AppDeployment" AS newer
            WHERE newer."appId" = deployment."appId" AND newer."sequence" > deployment."sequence"
        ) >= ${KEPT_SNAPSHOTS})
        AND (deployment."status" <> 'APPLIED' OR EXISTS (
            SELECT 1 FROM "AppDeployment" AS later
            WHERE later."appId" = deployment."appId" AND later."sequence" > deployment."sequence"
                AND later."status" = 'APPLIED' AND later."runtimeSpecHash" IS NOT NULL
        ))
        AND deployment."updatedAt" < ${settledBefore}
        AND NOT EXISTS (SELECT 1 FROM "replica" WHERE "deploymentId" = deployment."id")
        AND NOT EXISTS (SELECT 1 FROM "rollout" WHERE "deploymentId" = deployment."id" AND "endedAt" IS NULL)
        AND NOT EXISTS (
            SELECT 1 FROM "rollout" AS served
            WHERE served."deploymentId" = deployment."id" AND served."acceptedAt" IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM "rollout" AS later
                WHERE later."appId" = served."appId" AND later."acceptedAt" > served."acceptedAt"
                    AND later."startedAt" > served."startedAt"
            )
        )
        AND NOT EXISTS (SELECT 1 FROM "task" WHERE "appId" = deployment."appId" AND "finishedAt" IS NULL)`;

/**
 * Run daily by the worker. Every Deployment keeps the settings it ran with, encrypted, and seals its variables to each
 * Server of its Compute: secret values an App no longer uses would otherwise stay as long as it does, in both. Roll
 * back offers only the Deployments that keep their settings.
 */
export async function pruneRuntimeRecords(now = new Date()) {
    const settledBefore = new Date(now.getTime() - SETTLED_MS);
    const client = dataAccess.client;
    // The one that was live before keeps its settings too: a restart that fails or is cancelled takes the APPLIED from
    // the one that runs, and Cancel and a restore then go by the one before.
    const snapshots = await client.$executeRaw`
        UPDATE "AppDeployment" AS old SET "encryptedApp" = NULL
        WHERE old."encryptedApp" IS NOT NULL AND old."id" IN (${unusedDeployments(settledBefore)})
            AND (old."status" <> 'APPLIED' OR (
                SELECT count(*) FROM "AppDeployment" AS later
                WHERE later."appId" = old."appId" AND later."sequence" > old."sequence" AND later."status" = 'APPLIED'
            ) >= 2)`;
    const artifacts = await client.$executeRaw`
        DELETE FROM "sealed_artifact" WHERE "deploymentId" IN (${unusedDeployments(settledBefore)})`;
    await client.$executeRaw`
        UPDATE "AppDeployment" SET "runtimeSpecHash" = NULL
        WHERE "runtimeSpecHash" IS NOT NULL AND "id" IN (${unusedDeployments(settledBefore)})`;
    // One statement, so a spec kept again meanwhile is seen as just kept and stays.
    const specs = await client.$executeRaw`
        DELETE FROM "runtime_spec" AS spec
        WHERE spec."keptAt" < ${settledBefore}
            AND NOT EXISTS (SELECT 1 FROM "AppDeployment" WHERE "runtimeSpecHash" = spec."specHash")
            AND NOT EXISTS (SELECT 1 FROM "replica" WHERE "runtimeSpecHash" = spec."specHash")`;
    return { snapshots, artifacts, specs };
}
