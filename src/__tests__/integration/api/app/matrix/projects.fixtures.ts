import type { environmentsContracts } from "@/shared/contracts/app/environments";
import type { projectsContracts } from "@/shared/contracts/app/projects";
import type { stacksContracts } from "@/shared/contracts/app/stacks";
import type { variableRequestsContracts } from "@/shared/contracts/app/variable-requests";
import type { Fixture, OrganizationIds } from "./matrix.utils";

const INSTALLATION = "7d2c4b8e-1f3a-4c5d-9e6f-0a1b2c3d4e5f";
const repository = {
    githubAppInstallationId: INSTALLATION,
    githubRepositoryId: "7",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
};

export function projectsFixtures(ids: OrganizationIds) {
    const project = { params: { projectId: ids.projectId } };
    const app = { params: { appId: ids.appId } };
    return {
        listProjects: {},
        listProjectNames: {},
        getProjectCanvas: project,
        listGitHubRepositories: { query: { installationId: INSTALLATION, projectId: ids.projectId } },
        listGitHubBranches: { query: { ...repository, projectId: ids.projectId } },
        createApp: { ...project, body: { name: "worker", environmentId: ids.environmentId } },
        listDatabaseServers: { ...project, query: { environmentId: ids.environmentId, templateName: "Redis" } },
        createAppsFromTemplate: { ...project, body: { environmentId: ids.environmentId, templateName: "Redis" } },
        createAppFromQuickSource: { ...project, body: { environmentId: ids.environmentId, source: { kind: "empty" } } },
        renameApp: { ...app, body: { name: "web" } },
        deleteApp: app,
        listStagedChanges: { ...project, query: { environmentId: ids.environmentId, appIds: ids.appId } },
        deployProjectChanges: { ...project, body: { environmentId: ids.environmentId, appIds: [ids.appId] } },
        discardStagedChanges: { ...app, body: {} },
        createProject: { body: { name: "Shop" } },
        renameProject: { body: { projectId: ids.projectId, name: "Shop" } },
        deleteProject: { ...project, query: { confirmationName: "Shop" } },
    } satisfies Record<keyof typeof projectsContracts, Fixture> as Record<string, Fixture>;
}

export function environmentsFixtures(ids: OrganizationIds) {
    const environment = { params: { environmentId: ids.environmentId } };
    return {
        createEnvironment: {
            body: { name: "Staging 2", type: "STAGING", computeId: ids.computeId, projectId: ids.projectId },
        },
        setEnvironmentProtection: { ...environment, body: { protected: false } },
        deleteEnvironment: { ...environment, query: { confirmationName: "Production" } },
        getSharedVariables: environment,
        saveSharedVariables: { ...environment, body: { variables: "" } },
        connectZeeliVault: environment,
        getZeeliVaultChoices: {},
        linkZeeliVault: { ...environment, body: { vaultProjectId: "p1", vaultEnvironmentId: "e1" } },
        disconnectZeeliVault: environment,
        setZeeliVaultAutoDeploy: { ...environment, body: { autoDeploy: false } },
    } satisfies Record<keyof typeof environmentsContracts, Fixture> as Record<string, Fixture>;
}

export function stacksFixtures(ids: OrganizationIds) {
    const project = { params: { projectId: ids.projectId } };
    const stack = { params: { stackId: ids.stackId } };
    return {
        findStackComposeFiles: { ...project, query: { ...repository, branch: "main" } },
        readStackComposeFile: { ...project, query: { ...repository, branch: "main", path: "compose.yaml" } },
        analyzeStackDraft: { ...project, body: { name: "shop", sourceYaml: "services: {}", envFile: "" } },
        importCompose: {
            ...project,
            body: {
                draft: {
                    environmentId: ids.environmentId,
                    name: "shop",
                    source: { sourceType: "INLINE", sourceYaml: "services: {}" },
                },
                importId: "3e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b",
            },
        },
        linkFileStack: { ...project, body: { ...repository, environmentId: ids.environmentId, gitBranch: "main" } },
        deployStack: stack,
        retryStackDeployment: { params: { deploymentId: ids.stackDeploymentId } },
        planStack: stack,
        applyStackPlan: { params: { planId: ids.planId }, body: {} },
        requestStackSecrets: { ...stack, body: { appId: ids.appId, names: ["STRIPE_KEY"] } },
        setStackDeployMode: { ...stack, body: { automatic: false } },
        setStackPreviews: { ...stack, body: { enabled: false } },
        unlinkStack: stack,
        stopStack: stack,
        startStack: stack,
        restartStack: stack,
        deleteStack: { ...stack, query: { confirmationName: "shop" } },
    } satisfies Record<keyof typeof stacksContracts, Fixture> as Record<string, Fixture>;
}

export function variableRequestsFixtures(ids: OrganizationIds) {
    const request = { params: { requestId: ids.variableRequestId } };
    return {
        getVariableRequest: request,
        fulfillVariableRequest: { ...request, body: { values: { STRIPE_KEY: "sk_test" } } },
    } satisfies Record<keyof typeof variableRequestsContracts, Fixture> as Record<string, Fixture>;
}
