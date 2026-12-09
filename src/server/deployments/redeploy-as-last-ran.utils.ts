import dataAccess from "../adapters/db.client";

/**
 * So its Replicas mount their Volumes as they are now, as after a Volume restore or move. An App that never finished a
 * deployment, or that someone stopped, deploys nothing; one that fails is logged under `label` and the others still
 * deploy.
 */
export async function redeployAsLastRan(appIds: Iterable<string>, label: string) {
    const { default: appService } = await import("../apps/app.service");
    for (const appId of new Set(appIds)) {
        const last = await dataAccess.client.appDeployment.findFirst({
            where: { appId, status: "APPLIED" },
            orderBy: { createdAt: "desc" },
            select: { id: true },
        });
        if (!last) continue;
        await appService
            .redeployPrevious(appId, last.id, { trigger: "redeploy", triggeredBy: null })
            .catch((error) => console.error(`[${label}] An App was not deployed again.`, { appId, error }));
    }
}
