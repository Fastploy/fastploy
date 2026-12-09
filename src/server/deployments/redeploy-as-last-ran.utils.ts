import dataAccess from "../adapters/db.client";

/** One that failed or was cancelled does not count. */
async function deployedSince(appId: string, since: Date) {
    const deployments = await dataAccess.client.appDeployment.count({
        where: { appId, createdAt: { gte: since }, status: { notIn: ["ERROR", "CANCELLED", "SUPERSEDED"] } },
    });
    return deployments > 0;
}

/**
 * So its Replicas mount their Volumes as they are now, as after a Volume restore or move. An App that never finished a
 * deployment, or that someone stopped, deploys nothing; one that fails is logged under `label` and the others still
 * deploy. An App deployed since `since` is left alone, so a second call deploys only those whose deploy failed. True
 * once every deploy was accepted.
 */
export async function redeployAsLastRan(appIds: Iterable<string>, label: string, since?: Date): Promise<boolean> {
    const { default: appService } = await import("../apps/app.service");
    let accepted = true;
    for (const appId of new Set(appIds)) {
        if (since && (await deployedSince(appId, since))) continue;
        const last = await dataAccess.client.appDeployment.findFirst({
            where: { appId, status: "APPLIED" },
            orderBy: { createdAt: "desc" },
            select: { id: true },
        });
        if (!last) continue;
        await appService.redeployPrevious(appId, last.id, { trigger: "redeploy", triggeredBy: null }).catch((error) => {
            accepted = false;
            console.error(`[${label}] An App was not deployed again.`, { appId, error });
        });
    }
    return accepted;
}
