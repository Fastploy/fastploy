import { bind } from "@/api/bind";
import usageAlertService from "@/server/alerts/usage-alert.service";
import appService from "@/server/apps/app.service";
import appEventService from "@/server/apps/app-event.service";
import appGitSshKeyService from "@/server/apps/app-git-ssh-key.service";
import appVariablesService from "@/server/apps/app-variables.service";
import { appForViewer } from "@/server/apps/app-view.utils";
import monitoringService from "@/server/apps/monitoring.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import computeEntityService from "@/server/compute/compute.service";
import { SERVER_MEMBER } from "@/server/compute/compute-server.service";
import containerRegistryConnectionService from "@/server/connections/container-registry-connection.service";
import { FASTPLOY_BACKUPS_NAME } from "@/server/connections/fastploy-backups.service";
import gitConnectionService from "@/server/connections/git-connection.service";
import githubAppService from "@/server/connections/github-app.service";
import objectStorageConnectionService from "@/server/connections/object-storage-connection.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import deploymentService from "@/server/deployments/deployment.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import { actorName, originOf } from "@/server/deployments/deployment-origin.utils";
import projectDeploymentService from "@/server/deployments/project-deployment.service";
import metricsHistoryService, { appLivePoint } from "@/server/metrics/metrics-history.service";
import usageSamplerService from "@/server/metrics/usage-sampler.service";
import environmentService from "@/server/projects/environment.service";
import projectConnectionsService from "@/server/projects/project-connections.service";
import type { AppConnection } from "@/server/projects/project-network-dependencies.utils";
import runtimeClient from "@/server/runtime/runtime-client";
import { rolloutSignal } from "@/server/signals/rollout.signal";
import stackService from "@/server/stacks/stack.service";
import { appsContracts } from "@/shared/contracts/app/apps";
import { changesWhatRuns, leftImage, NO_IMAGE_TO_ROLL_BACK_TO } from "@/shared/model/deployment-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

/**
 * A Backup schedule's Storage Connection, from the ones the page reads anyway. Only Fastploy Backups, when this
 * installation no longer offers it, is missing from them.
 */
function storageOf(id: string, connections: { id: string; name: string; managed: boolean }[]) {
    const connection = connections.find((each) => each.id === id);
    return connection
        ? { name: connection.name, managed: connection.managed }
        : { name: FASTPLOY_BACKUPS_NAME, managed: true };
}

async function runningCommitOf(app: { id: string; appType: string; sourceType: string }) {
    if (app.appType !== "APP" || app.sourceType === "CONTAINER") return undefined;
    return appDeploymentService.getRunningCommit(app.id);
}

/** File contents may be credentials, and only people who can change the App make or replace its Webhook. */
async function writableOf(app: { id: string; deployHookIdHash: string | null }) {
    return {
        fileMounts: await appService.getFileMountsWithContent(app.id),
        hasDeployHook: app.deployHookIdHash !== null,
    };
}

type StoredApp = Awaited<ReturnType<typeof appService.getById>>;

async function settingsOf(session: UserSession, app: StoredApp) {
    const { organizationId } = session;
    const appId = app.id;
    const canWrite = UserGroupUtils.sessionHasWriteAccessForApp(session, appId);
    const [
        writable,
        storageConnections,
        registryConnections,
        gitConnections,
        githubInstallations,
        volumeBackups,
        gitSshPublicKey,
        everDeployed,
        pushDeploySiblings,
        variableViews,
        zeeliVaultLink,
        environments,
        pending,
        runningCommit,
    ] = await Promise.all([
        canWrite ? writableOf(app) : undefined,
        objectStorageConnectionService.getAll(organizationId),
        containerRegistryConnectionService.getAll(organizationId),
        gitConnectionService.getAll(organizationId),
        githubAppService.getInstallations(organizationId),
        backupPolicyService.getForApp(organizationId, appId),
        appGitSshKeyService.getPublicKey(appId),
        appDeploymentService.hasAny(appId),
        appService.countPushDeploySiblings(organizationId, app),
        appVariablesService.getViews(appId, canWrite),
        zeeliVaultLinkService.getView(organizationId, app.environmentId),
        environmentService.getAllForProjectWithServers(organizationId, app.projectId, SERVER_MEMBER),
        canWrite ? projectDeploymentService.getPending(organizationId, app.environmentId, [appId]) : [],
        runningCommitOf(app),
    ]);
    return {
        storageConnections,
        registryConnections,
        gitConnections,
        githubInstallations,
        volumeBackups: volumeBackups.map((policy) => ({
            ...policy,
            storageConnection: storageOf(policy.storageConnectionId, storageConnections),
        })),
        gitSshPublicKey,
        pushDeploySiblings,
        variables: variableViews.app,
        zeeliVaultLink,
        environmentCount: environments.length,
        previews: {
            // Previews run unreviewed code, so never beside the App or in a production Environment, and an
            // Environment Preview belongs to its pull request.
            environments: environments
                .filter(({ id, type }) => id !== app.environmentId && type !== "PRODUCTION" && type !== "PREVIEW")
                .map(({ id, name }) => ({ id, name })),
            variables: variableViews.preview,
        },
        writable,
        // A new App's Deploy button already says it all; after that, saved changes wait for a deploy.
        undeployed: everDeployed ? pending[0]?.changes : undefined,
        undeployedNeedsBuild: pending[0]?.needsBuild,
        // A new App's Deploy button would fail on it too, so it is said whether or not the App ever deployed.
        undeployedProblem: pending[0]?.problem,
        undeployedVariables: everDeployed ? pending[0]?.variables : undefined,
        runningCommit,
        privilegedAllowed: process.env.FP_ENABLE_PRIVILEGED_APPS === "true",
        serverCount: environments.find(({ id }) => id === app.environmentId)?.compute._count.nodes ?? 0,
    };
}

/**
 * Such as `db, by DATABASE_URL`: the Apps the person may read that this App reaches, as the canvas draws them, or
 * with `toward` the Apps that reach it.
 */
function appConnections(
    appId: string,
    connections: AppConnection[] = [],
    readable: { id: string; name: string }[],
    toward: "out" | "in" = "out",
) {
    const names = new Map(readable.map(({ id, name }) => [id, name]));
    return connections.flatMap(({ source, target, variables }) => {
        const [self, other] = toward === "out" ? [source, target] : [target, source];
        const name = names.get(other);
        return self === appId && name !== undefined ? [{ appId: other, name, variables }] : [];
    });
}

export const appsRoutes = [
    bind(appsContracts.getApp, async ({ identity: { session }, params: { appId } }) => {
        const [app, everDeployed, stackMembership] = await Promise.all([
            appService.getExtendedById(appId),
            appDeploymentService.hasAny(appId),
            stackService.getAppMembership(session.organizationId, appId),
        ]);
        const [names, source, connections] = await Promise.all([
            appService.getNamesByProjectId(app.projectId),
            app.previewSourceAppId ? appService.getByIdOrUndefined(app.previewSourceAppId) : null,
            projectConnectionsService.forEnvironments(session.organizationId, [app.environmentId]),
        ]);
        const projectApps = names.filter((item) => UserGroupUtils.sessionHasReadAccessForApp(session, item.id));
        return {
            app: appForViewer(session, app),
            role: UserGroupUtils.sessionHasWriteAccessForApp(session, appId)
                ? RolePermissionEnum.READWRITE
                : RolePermissionEnum.READ,
            everDeployed,
            stackMembership: stackMembership ?? null,
            projectApps,
            previewSource: source && {
                projectId: source.projectId,
                environmentId: source.environmentId,
                appId: source.id,
            },
            connectsTo: appConnections(appId, connections.get(app.environmentId), projectApps),
            usedBy: appConnections(appId, connections.get(app.environmentId), projectApps, "in"),
        };
    }),
    bind(appsContracts.getAppSettings, ({ identity: { session }, resolved: { app } }) => settingsOf(session, app)),
    bind(appsContracts.listAppDeployments, ({ resolved: { app } }) => deploymentService.getDeploymentHistory(app.id)),
    bind(
        appsContracts.getDeploymentFileSource,
        async ({ params }) => (await appDeploymentService.getFileSource(params.appId, params.deploymentId)) ?? null,
    ),
    bind(appsContracts.getDeployState, async ({ identity: { session }, params: { appId } }) => {
        const [changes, running, app] = await Promise.all([
            projectDeploymentService.changesOf(session.organizationId, appId),
            appDeploymentService.getRunningRevision(appId),
            appService.getById(appId),
        ]);
        const branchHead = running ? await githubAppService.getBranchHead(session.organizationId, app) : undefined;
        return { changes, runningCommit: running?.gitCommitHash ?? undefined, branchHead };
    }),
    bind(appsContracts.listAppReplicas, async ({ resolved: { app } }) =>
        (await runtimeClient.liveReplicas(app.id)).map(
            ({ id, serverName, desiredState, phase, ready, restarts, serverReach }) => ({
                replicaId: id,
                serverName,
                phase,
                ready,
                draining: desiredState === "DRAIN",
                restarts,
                serverReach,
            }),
        ),
    ),
    bind(appsContracts.listAppEvents, ({ resolved: { app } }) => appEventService.listForApp(app.id)),
    bind(appsContracts.getAppResources, ({ resolved: { app } }) =>
        monitoringService.getMonitoringForApp(app.environmentId, app.id),
    ),
    bind(appsContracts.getAppMetrics, async ({ identity, params: { appId }, query: { range } }) => {
        const [points, markers, alertLevels] = await Promise.all([
            metricsHistoryService.appSeries(appId, range),
            metricsHistoryService.deploymentMarkers(appId, range),
            usageAlertService.appAlertLevels(identity.session.organizationId),
        ]);
        return { points, markers, alertLevels };
    }),
    bind(appsContracts.getLiveAppMetrics, async ({ resolved: { app } }) => {
        const compute = await computeEntityService.getComputeForEnvironment(app.environmentId);
        const usage = await usageSamplerService.live(compute.id);
        return (usage && appLivePoint(usage, app.id)) ?? null;
    }),
    bind(appsContracts.getLiveReplicaCpu, async ({ resolved: { app } }) => {
        const compute = await computeEntityService.getComputeForEnvironment(app.environmentId);
        return usageSamplerService.liveReplicaCpu(compute.id, app.id);
    }),
    bind(appsContracts.deployApp, async ({ identity, params: { appId }, body }) => {
        // Nothing changed since the running Deployment: it runs the same again, and its row says so.
        const changes = await projectDeploymentService.changesOf(identity.session.organizationId, appId);
        const origin = await originOf(identity, changesWhatRuns(changes) ? "deploy" : "redeploy");
        // Changed settings deploy with the running commit; a rebuild, like a deploy without changes, takes the newest.
        const revision = body.forceBuild ? undefined : await projectDeploymentService.keptRevision(appId, changes);
        const deploymentId = await appService.requestDeploy(
            appId,
            body.forceBuild,
            body.deploymentId,
            revision,
            origin,
        );
        return { deploymentId };
    }),
    bind(appsContracts.rollBackApp, async ({ identity, params, resolved: { app } }) => {
        const target = await deploymentService.getDeploymentHistoryEntryById(app.id, params.deploymentId);
        if (!target) throw new ServiceException("That Deployment is no longer available to roll back to.");
        if (!leftImage(target.status)) throw new ServiceException(NO_IMAGE_TO_ROLL_BACK_TO);
        const origin = await originOf(identity, "rollback");
        const deploymentId = await appService.redeployPrevious(app.id, params.deploymentId, origin);
        const label = target.image || target.gitCommit?.slice(0, 7) || "the earlier Deployment";
        return { deploymentId, message: `Rolling back to ${label}.` };
    }),
    bind(appsContracts.cancelAppDeployment, async ({ identity: { session }, params }) => {
        await deploymentCancelService.cancel(params.appId, params.deploymentId, await actorName(session));
        return undefined;
    }),
    bind(appsContracts.cancelStackDeployment, async ({ identity, params }) => {
        await deploymentCancelService.cancelStack(identity, params.stackId, await actorName(identity.session));
        return undefined;
    }),
    bind(appsContracts.stopApp, async ({ params: { appId } }) => {
        await deploymentService.stopApp(await appService.getExtendedById(appId));
        return undefined;
    }),
    bind(appsContracts.startApp, async ({ params: { appId } }) => {
        await deploymentService.startApp(await appService.getExtendedById(appId));
        return undefined;
    }),
    bind(appsContracts.restartApp, async ({ params: { appId } }) => {
        // Not awaited: a slow start would outlast the request; the App's status shows the new Replicas.
        const deploymentId = await deploymentService.restartApp(await appService.getExtendedById(appId), false);
        await rolloutSignal.publish({ appId, deploymentId });
        return undefined;
    }),
    bind(appsContracts.replaceDeployHook, async ({ params: { appId } }) => {
        const issued = await appService.issueDeployHookId(appId, true);
        return { deployHookId: issued.created ? issued.deployHookId : undefined };
    }),
];
