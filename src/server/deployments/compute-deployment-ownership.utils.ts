import dataAccess from "../adapters/db.client";

export async function ownsComputeDeployment(computeId: string | undefined, deploymentId: string, appId?: string) {
    if (!computeId || !/^[a-zA-Z0-9_-]{1,128}$/.test(deploymentId)) return false;
    return !!(await dataAccess.client.appDeployment.findFirst({
        where: { id: deploymentId, ...(appId ? { appId } : {}), app: { environment: { computeId } } },
        select: { id: true },
    }));
}
