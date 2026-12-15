import type { appNetworkingContracts } from "@/shared/contracts/app/app-networking";
import type { appSettingsContracts } from "@/shared/contracts/app/app-settings";
import type { appVariablesContracts } from "@/shared/contracts/app/app-variables";
import type { Fixture, OrganizationIds } from "./matrix.utils";

const INSTALLATION = "7d2c4b8e-1f3a-4c5d-9e6f-0a1b2c3d4e5f";
const repository = {
    githubAppInstallationId: INSTALLATION,
    githubRepositoryId: "7",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
};
const image = { sourceType: "CONTAINER", containerImageSource: "nginx:1" };
const variables = { variables: "A=1", revision: "r1" };

export function appSettingsFixtures(ids: OrganizationIds) {
    const app = { params: { appId: ids.appId } };
    return {
        saveAppSource: { ...app, body: image },
        ensureAppGitSshKey: app,
        regenerateAppGitSshKey: app,
        listAppGitBranches: { ...app, body: { sourceType: "GITHUB", ...repository } },
        listAppBranches: app,
        saveAppBranch: { ...app, body: { gitBranch: "main", rootDirectory: "" } },
        listAppGitHubRepositories: { ...app, query: { installationId: INSTALLATION } },
        detectAppDockerfile: {
            ...app,
            body: { sourceType: "GIT_SSH", gitUrl: "git@github.com:acme/shop.git", gitBranch: "main" },
        },
        saveAppBuildConfig: { ...app, body: { buildMethod: "AUTOMATIC" } },
        saveAppGitAutomation: { ...app, body: { autoDeploy: true, deployTrigger: "PUSH" } },
        saveAppPreDeployStep: { ...app, body: { preDeployCommand: "" } },
        saveAppContainerConfig: {
            ...app,
            body: { securityContextRunAsUser: null, securityContextRunAsGroup: null, securityContextFsGroup: null },
        },
        saveAppResourceLimits: {
            ...app,
            body: {
                replicas: 1,
                autoscalingEnabled: false,
                autoscalingMinReplicas: 1,
                autoscalingMaxReplicas: 3,
                autoscalingCpuUtilization: 80,
                availabilityMode: "STANDARD",
                memoryReservation: null,
                memoryLimit: null,
                cpuReservation: null,
                cpuLimit: null,
            },
        },
        saveAppHealthCheck: { ...app, body: { appId: ids.appId, enabled: false } },
        saveAppPreviews: { ...app, body: { previewsEnabled: false, previewEnvironmentId: "" } },
        saveAppPreviewVariables: { ...app, body: variables },
    } satisfies Record<keyof typeof appSettingsContracts, Fixture> as Record<string, Fixture>;
}

export function appNetworkingFixtures(ids: OrganizationIds) {
    const app = { params: { appId: ids.appId } };
    return {
        saveAppPort: { ...app, body: { port: 8080 } },
        deleteAppPort: { params: { appId: ids.appId, portId: ids.portId } },
        saveAppPublicPort: { ...app, body: { port: 25565, publicPort: 30566 } },
        listAppPortAddresses: app,
        deleteAppPublicPort: { params: { appId: ids.appId, publicPortId: ids.appPublicPortId } },
        saveAppBasicAuth: { ...app, body: { username: "grace", password: "secret" } },
        deleteAppBasicAuth: { params: { appId: ids.appId, basicAuthId: ids.basicAuthId } },
        saveAppProtection: { ...app, body: { protection: "NONE" } },
        saveAppTrafficRules: { ...app, body: { inboundTraffic: "ALLOW_ALL", outboundTraffic: "ALLOW_ALL" } },
        saveAppTrafficProtection: { ...app, body: {} },
    } satisfies Record<keyof typeof appNetworkingContracts, Fixture> as Record<string, Fixture>;
}

export function appVariablesFixtures(ids: OrganizationIds) {
    const app = { params: { appId: ids.appId } };
    return {
        saveAppVariables: { ...app, body: variables },
        saveAppBuildVariableNames: { ...app, body: { buildVariableNames: ["API_URL"] } },
        listAppZeeliVaultKeys: app,
        readAppEnvFiles: app,
        listAppReferenceVariables: app,
        connectAppToDatabase: { ...app, body: { databaseAppId: ids.appId } },
        saveAppZeeliVaultSelection: { ...app, body: { vaultSelection: "ALL", vaultKeys: [] } },
    } satisfies Record<keyof typeof appVariablesContracts, Fixture> as Record<string, Fixture>;
}
