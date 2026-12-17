import type { appsContracts } from "@/shared/contracts/app/apps";
import type { Fixture, OrganizationIds } from "./matrix.utils";

export function appsFixtures(ids: OrganizationIds) {
    const app = { params: { appId: ids.appId } };
    const deployment = { params: { appId: ids.appId, deploymentId: ids.deploymentId } };
    return {
        getApp: app,
        getAppSettings: app,
        listAppDeployments: app,
        getDeploymentFileSource: deployment,
        getDeployState: app,
        listAppReplicas: app,
        listAppEvents: app,
        getAppResources: app,
        getAppMetrics: { ...app, query: { range: "1h" } },
        getLiveAppMetrics: app,
        getLiveReplicaCpu: app,
        deployApp: { ...app, body: {} },
        rollBackApp: deployment,
        cancelAppDeployment: deployment,
        cancelStackDeployment: { params: { stackId: ids.stackId } },
        stopApp: app,
        startApp: app,
        restartApp: app,
        replaceDeployHook: app,
    } satisfies Record<keyof typeof appsContracts, Fixture> as Record<string, Fixture>;
}
