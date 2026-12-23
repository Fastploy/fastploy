import { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { OPEN_DEPLOYMENTS } from "../deployments/app-deployment.service";

/** Work that began before the pass has written the rows that name what it uses by then. */
const SETTLED_MS = 24 * 60 * 60 * 1000;

/**
 * Deployments that can never run again: their settings were cleared (`forgetOldSnapshots`), so nobody can roll back to
 * them, and nothing runs, places or starts them. An App's commands, Cron jobs, restores and next start use the
 * Deployment of its newest accepted rollout; a task names its bundle only in its payload, so an App with an open one
 * keeps all of its bundles.
 */
const unusedDeployments = (settledBefore: Date) => Prisma.sql`
    SELECT deployment."id" FROM "AppDeployment" AS deployment
    WHERE deployment."encryptedApp" IS NULL
        AND deployment."status" NOT IN (${Prisma.join([...OPEN_DEPLOYMENTS, "APPLIED"])})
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
 * Run daily by the worker. Every Deployment seals its variables to each Server of its Compute, and both those bundles
 * and the runtime specs would otherwise stay as long as its App does.
 */
export async function pruneRuntimeRecords(now = new Date()) {
    const settledBefore = new Date(now.getTime() - SETTLED_MS);
    const client = dataAccess.client;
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
    return { artifacts, specs };
}
