import { bind } from "@/api/bind";
import appService from "@/server/apps/app.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import deploymentService from "@/server/deployments/deployment.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import deploymentLogService from "@/server/deployments/deployment-logs.service";
import { actorName, originOf } from "@/server/deployments/deployment-origin.utils";
import { rolloutSignal } from "@/server/signals/rollout.signal";
import { requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import { deployContracts } from "@/shared/contracts/v1/app-deploy";
import { leftImage, NO_IMAGE_TO_ROLL_BACK_TO } from "@/shared/model/deployment-info.model";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";

export const deployRoutes = [
    bind(deployContracts.listDeployments, async ({ resolved }) => {
        const { app } = resolved;
        const deployments = await deploymentService.getDeploymentHistory(app.id);
        return deployments.map((deployment) => ({ ...deployment, appId: app.id }));
    }),
    bind(deployContracts.getDeployment, async ({ params, resolved: { app } }) => {
        const deployment = await requireDeployment(app, params.deploymentId);
        return { ...deployment, appId: app.id };
    }),
    bind(deployContracts.getDeploymentLogs, async ({ params, query, resolved: { app } }) => {
        const deployment = await requireDeployment(app, params.deploymentId);
        const logs = await deploymentLogService.getLogsById(params.deploymentId, query.tailLines);
        return { appId: app.id, deploymentId: deployment.deploymentId, tailLines: query.tailLines ?? null, logs };
    }),
    bind(deployContracts.deployApp, async ({ query, identity, resolved }) => {
        const { app } = resolved;
        const origin = await originOf(identity, "deploy");
        const deploymentId =
            query.tag === undefined
                ? await appService.requestDeploy(app.id, query.forceRebuild, undefined, undefined, origin)
                : await appService.deployImage(app, query.tag, origin);
        return startedDeployment(app, deploymentId);
    }),
    bind(deployContracts.rollbackDeployment, async ({ params, identity, resolved: { app } }) => {
        const target = await requireDeployment(app, params.deploymentId);
        if (!leftImage(target.status)) throw new ServiceException(NO_IMAGE_TO_ROLL_BACK_TO);
        const origin = await originOf(identity, "rollback");
        return startedDeployment(app, await appService.redeployPrevious(app.id, params.deploymentId, origin));
    }),
    bind(deployContracts.cancelDeployment, async ({ params, identity, resolved }) => {
        const { app } = resolved;
        await deploymentCancelService.cancel(app.id, params.deploymentId, await actorName(identity.session));
        return { deploymentId: params.deploymentId, status: "CANCELLED" as const };
    }),
    bind(deployContracts.cancelStackDeployment, async ({ params, identity }) => {
        const cancelledBy = await actorName(identity.session);
        return {
            stackDeploymentId: await deploymentCancelService.cancelStack(identity, params.stackId, cancelledBy),
        };
    }),
    bind(deployContracts.getDeployHook, async ({ resolved }) => {
        const { app } = resolved;
        return { exists: app.deployHookIdHash !== null };
    }),
    bind(deployContracts.issueDeployHook, async ({ query, resolved }) => {
        // A full-role key: the URL keeps deploying after the key that made it is revoked.
        const { app } = resolved;
        const issued = await appService.issueDeployHookId(app.id, query.rotate);
        if (!issued.created) return { created: false };
        return { url: `${requiredPublicOrigin()}/api/v1/deploy-hook?id=${issued.deployHookId}`, created: true };
    }),
    bind(deployContracts.restartApp, async ({ resolved }) => {
        const { app } = resolved;
        // Not awaited: a slow start would outlast the request.
        const deploymentId = await deploymentService.restartApp(await appService.getExtendedById(app.id), false);
        await rolloutSignal.publish({ appId: app.id, deploymentId });
        return { deploymentId };
    }),
];

/**
 * The Deployment just started, with its status and why it waits, so a client follows it as any other. The history
 * names a reason only once a Deployment failed; the request's record holds the one the worker retries on.
 */
async function startedDeployment(app: { id: string; environmentId: string }, deploymentId: string) {
    const { status } = await requireDeployment(app, deploymentId);
    const errorMessage = (await appDeploymentService.getRecords(app.id, [deploymentId])).get(
        deploymentId,
    )?.errorMessage;
    return { deploymentId, status, ...(errorMessage ? { errorMessage } : {}) };
}

async function requireDeployment(app: { id: string; environmentId: string }, deploymentId: string) {
    const deployment = await deploymentService.getDeploymentHistoryEntryById(app.id, deploymentId);
    if (!deployment) throw new ApiNotFoundException();
    // A request still queued has no log yet.
    const owner = await deploymentLogService.getOwnerAppId(deploymentId);
    if (owner !== null && owner !== app.id) throw new ApiNotFoundException();
    return deployment;
}
