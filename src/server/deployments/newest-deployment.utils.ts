import { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";

type NewestDeployment = { appId: string; status: string; gitCommitHash: string | null };

/**
 * Of any status. PostgreSQL picks each App's row by its index: Prisma applies `distinct` in memory, after it fetched
 * every Deployment the Apps ever had.
 */
export async function newestDeployments(appIds: string[]): Promise<Map<string, NewestDeployment>> {
    if (appIds.length === 0) return new Map();
    const newest = await dataAccess.client.$queryRaw<NewestDeployment[]>`
        SELECT newest."appId", newest."status", newest."gitCommitHash"
        FROM "App" AS app
        CROSS JOIN LATERAL (
            SELECT deployment."appId", deployment."status", deployment."gitCommitHash"
            FROM "AppDeployment" AS deployment
            WHERE deployment."appId" = app."id" ORDER BY deployment."sequence" DESC LIMIT 1
        ) AS newest
        WHERE app."id" IN (${Prisma.join(appIds)})`;
    return new Map(newest.map((deployment) => [deployment.appId, deployment]));
}

/**
 * The ID of the Deployment each App runs or is about to run. A failed stack reservation never runs, so it does not
 * count. An open one whose last attempt hit an error that may pass still counts until it gives up and ends as ERROR.
 */
export async function lastDeliveredIds(appIds: string[]): Promise<string[]> {
    if (appIds.length === 0) return [];
    const newest = await dataAccess.client.$queryRaw<{ id: string }[]>`
        SELECT newest."id"
        FROM "App" AS app
        CROSS JOIN LATERAL (
            SELECT deployment."id" FROM "AppDeployment" AS deployment
            WHERE deployment."appId" = app."id"
                AND deployment."status" IN ('APPLIED', 'DEPLOYING', 'PENDING', 'BUILDING')
                AND NOT (
                    deployment."status" IN ('PENDING', 'BUILDING')
                    AND EXISTS (
                        SELECT 1 FROM "StackDeploymentApp" AS reservation
                        JOIN "StackDeployment" AS stack ON stack."id" = reservation."stackDeploymentId"
                        WHERE reservation."deploymentId" = deployment."id" AND stack."status" = 'ERROR'
                    )
                )
            ORDER BY deployment."sequence" DESC LIMIT 1
        ) AS newest
        WHERE app."id" IN (${Prisma.join(appIds)})`;
    return newest.map(({ id }) => id);
}
