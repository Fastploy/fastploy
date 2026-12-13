import type { App } from "@prisma/client";
import type * as z from "zod";
import { bind } from "@/api/bind";
import appService from "@/server/apps/app.service";
import appGitSshKeyService from "@/server/apps/app-git-ssh-key.service";
import appVariablesService from "@/server/apps/app-variables.service";
import exposedPortService from "@/server/apps/exposed-port.service";
import gitService from "@/server/builds/git.service";
import containerRegistryConnectionService from "@/server/connections/container-registry-connection.service";
import gitConnectionService from "@/server/connections/git-connection.service";
import githubAppService from "@/server/connections/github-app.service";
import previewDeploymentService from "@/server/deployments/preview-deployment.service";
import environmentPreviewService from "@/server/stacks/file/environment-preview.service";
import { ensureOrgAdmin } from "@/server/utils/shared-authorization.utils";
import { appSettingsContracts } from "@/shared/contracts/app/app-settings";
import {
    type AppBuildConfigModel,
    normalizeRootDirectory,
    rootDirectoryZodModel,
} from "@/shared/model/app-build-config.model";
import { type appContainerConfigZodModel, containerCommandText } from "@/shared/model/app-container-config.model";
import { toWatchPaths } from "@/shared/model/app-git-automation.model";
import type { AppResourceLimitsModel } from "@/shared/model/app-resource-limits.model";
import {
    type AppDockerfileDetectionModel,
    type AppSourceInfoInputModel,
    appSourceInfoContainerZodModel,
    appSourceInfoGitHubZodModel,
    appSourceInfoGitSshZodModel,
    appSourceInfoGitZodModel,
} from "@/shared/model/app-source-info.model";
import { FormValidationException } from "@/shared/model/form-validation-exception.model";
import type { HealthCheckModel } from "@/shared/model/health-check.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { isGitSource } from "@/shared/utils/git-source.utils";

async function resolveGitConnection<
    T extends { sourceType: string; gitConnectionId?: string | null; gitUrl?: string | null },
>(organizationId: string, source: T) {
    if (source.sourceType !== "GIT" || !source.gitConnectionId) return source;
    const connection = await gitConnectionService.getCredentialsForRepository(
        organizationId,
        source.gitConnectionId,
        source.gitUrl ?? "",
    );
    return { ...source, gitUsername: connection.username, gitToken: connection.token };
}

async function detectionSource(organizationId: string, source: AppDockerfileDetectionModel) {
    if (source.sourceType !== "GITHUB") return resolveGitConnection(organizationId, source);
    const credentials = await githubAppService.getRepositoryCredentials(organizationId, source);
    return { ...source, gitUrl: credentials.gitUrl, gitUsername: credentials.username, gitToken: credentials.token };
}

function parseSourceForm<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input);
    if (!result.success)
        throw new FormValidationException("Correct the highlighted fields.", result.error.flatten().fieldErrors);
    return result.data;
}

function railpackRootDirectory(
    input: { buildMethod: string; rootDirectory?: string | null },
    existingApp: Pick<App, "rootDirectory">,
) {
    if (input.buildMethod === "DOCKERFILE" || input.rootDirectory === undefined) return existingApp.rootDirectory;
    const parsed = rootDirectoryZodModel.safeParse(input.rootDirectory ?? "");
    if (!parsed.success)
        throw new FormValidationException("Correct the highlighted fields.", {
            rootDirectory: [parsed.error.issues[0]?.message ?? "Enter a folder inside the repository."],
        });
    return normalizeRootDirectory(parsed.data);
}

function dockerfilePathFor(
    input: { buildMethod: string; dockerfilePath?: string | null },
    existingApp: Pick<App, "dockerfilePath">,
) {
    return input.buildMethod === "DOCKERFILE"
        ? (input.dockerfilePath ?? existingApp.dockerfilePath)
        : existingApp.dockerfilePath;
}

function requireDockerfilePath(input: { buildMethod: string; dockerfilePath?: string | null }) {
    if (input.buildMethod === "DOCKERFILE" && !input.dockerfilePath)
        throw new FormValidationException("Correct the highlighted fields.", {
            dockerfilePath: ["Path to Dockerfile is required when using the Dockerfile build method."],
        });
}

const NO_IMAGE = {
    containerImageSource: null,
    containerRegistryUsername: null,
    containerRegistryPassword: null,
    containerRegistryConnectionId: null,
};
const NO_GITHUB = {
    githubAppInstallationId: null,
    githubRepositoryId: null,
    githubRepositoryOwner: null,
    githubRepositoryName: null,
};

function gitBuild(
    validated: { buildMethod: string; dockerfilePath?: string | null; rootDirectory?: string | null },
    existingApp: App,
) {
    requireDockerfilePath(validated);
    return {
        dockerfilePath: dockerfilePathFor(validated, existingApp),
        rootDirectory: railpackRootDirectory(validated, existingApp),
    };
}

async function saveGithubSource(existingApp: App, organizationId: string, inputData: AppSourceInfoInputModel) {
    const validatedData = parseSourceForm(appSourceInfoGitHubZodModel, inputData);
    await githubAppService.assertRepositorySelection(organizationId, validatedData);
    const build = gitBuild(validatedData, existingApp);
    await appService.save({
        ...existingApp,
        ...validatedData,
        gitUrl: `https://github.com/${validatedData.githubRepositoryOwner}/${validatedData.githubRepositoryName}.git`,
        gitUsername: null,
        gitToken: null,
        gitConnectionId: null,
        ...build,
        ...NO_IMAGE,
        sourceType: "GITHUB",
        id: existingApp.id,
    });
}

async function saveHttpsGitSource(existingApp: App, organizationId: string, inputData: AppSourceInfoInputModel) {
    const validatedData = parseSourceForm(appSourceInfoGitZodModel, inputData);
    if (validatedData.gitConnectionId)
        await gitConnectionService.getCredentialsForRepository(
            organizationId,
            validatedData.gitConnectionId,
            validatedData.gitUrl,
        );
    const build = gitBuild(validatedData, existingApp);
    await appService.save({
        ...existingApp,
        ...validatedData,
        gitUsername: validatedData.gitUsername || null,
        gitToken: validatedData.gitToken || null,
        gitConnectionId: validatedData.gitConnectionId || null,
        ...NO_GITHUB,
        ...build,
        ...NO_IMAGE,
        sourceType: "GIT",
        id: existingApp.id,
    });
}

async function saveSshGitSource(existingApp: App, _organizationId: string, inputData: AppSourceInfoInputModel) {
    const validatedData = parseSourceForm(appSourceInfoGitSshZodModel, inputData);
    const build = gitBuild(validatedData, existingApp);
    const publicKey = await appGitSshKeyService.getPublicKey(existingApp.id);
    if (!publicKey) throw new ServiceException("Generate a deploy key before saving a Git SSH source.");
    await appService.save({
        ...existingApp,
        ...validatedData,
        gitUsername: null,
        gitToken: null,
        gitConnectionId: null,
        ...NO_GITHUB,
        ...build,
        ...NO_IMAGE,
        sourceType: "GIT_SSH",
        id: existingApp.id,
    });
}

async function saveContainerSource(existingApp: App, organizationId: string, inputData: AppSourceInfoInputModel) {
    const validatedData = parseSourceForm(appSourceInfoContainerZodModel, inputData);
    if (validatedData.containerRegistryConnectionId)
        await containerRegistryConnectionService.getCredentialsForImage(
            organizationId,
            validatedData.containerRegistryConnectionId,
            validatedData.containerImageSource,
        );
    await appService.save({
        ...existingApp,
        ...validatedData,
        containerRegistryUsername: validatedData.containerRegistryUsername || null,
        containerRegistryPassword: validatedData.containerRegistryPassword || null,
        containerRegistryConnectionId: validatedData.containerRegistryConnectionId || null,
        gitUrl: null,
        gitBranch: null,
        gitUsername: null,
        gitToken: null,
        gitConnectionId: null,
        ...NO_GITHUB,
        sourceType: "CONTAINER",
        id: existingApp.id,
    });
}

/** Before the first deploy, the port follows what the new source exposes. */
async function adoptExposedPort(organizationId: string, appId: string) {
    const app = await appService.getById(appId);
    if (app.sourceType === "CONTAINER") return exposedPortService.adoptFromImage(organizationId, app);
    const source = await detectionSource(organizationId, app as AppDockerfileDetectionModel).catch(() => undefined);
    if (source) await exposedPortService.adoptFromDockerfile(app, { ...source, id: app.id });
}

const sourceSavers: Record<
    AppSourceInfoInputModel["sourceType"],
    (existingApp: App, organizationId: string, inputData: AppSourceInfoInputModel) => Promise<void>
> = {
    GITHUB: saveGithubSource,
    GIT: saveHttpsGitSource,
    GIT_SSH: saveSshGitSource,
    CONTAINER: saveContainerSource,
};

/** The branches of the App's own repository, read with the credentials it deploys with. */
async function branchesOf(organizationId: string, appId: string) {
    const stored = await appService.getById(appId);
    if (stored.sourceType === "GITHUB") return githubAppService.listBranches(organizationId, githubSelection(stored));
    if (!isGitSource(stored.sourceType))
        throw new ServiceException("Only an App built from a repository has branches.");
    const app = await appService.getExtendedForExecution(appId);
    return gitService.listRemoteBranches({ ...app, gitUrl: app.gitUrl ?? "" } as Parameters<
        typeof gitService.listRemoteBranches
    >[0]);
}

type GitHubFields = "githubAppInstallationId" | "githubRepositoryId" | "githubRepositoryOwner" | "githubRepositoryName";

function githubSelection(app: Partial<Pick<App, GitHubFields>>) {
    return {
        githubAppInstallationId: app.githubAppInstallationId ?? "",
        githubRepositoryId: app.githubRepositoryId ?? "",
        githubRepositoryOwner: app.githubRepositoryOwner ?? "",
        githubRepositoryName: app.githubRepositoryName ?? "",
    };
}

/** A branch the repository no longer has fails the next build, so only one it has now is saved. */
async function checkBranch(organizationId: string, app: App, branch: string) {
    if (!isGitSource(app.sourceType)) throw new ServiceException("Only an App built from a repository has a branch.");
    if (app.previewSourceAppId) throw new ServiceException("Previews follow their pull request.");
    if (branch === app.gitBranch || (await branchesOf(organizationId, app.id)).includes(branch)) return;
    throw new FormValidationException("Correct the highlighted fields.", {
        gitBranch: [`The repository has no branch ${branch}. Choose one of its branches.`],
    });
}

function buildConfigChange(appId: string, data: AppBuildConfigModel) {
    if (data.buildMethod !== "DOCKERFILE") return { id: appId, buildMethod: data.buildMethod };
    return {
        id: appId,
        buildMethod: data.buildMethod,
        dockerfilePath: data.dockerfilePath,
        dockerBuildContext: data.dockerBuildContext || null,
        dockerBuildTarget: data.dockerBuildTarget || null,
        ...(data.dockerBuildArgs ? { dockerBuildArgs: data.dockerBuildArgs } : {}),
    };
}

/** The App service checks every other Replica, autoscaling and Volume rule on save. */
function checkResourceLimits(limits: AppResourceLimitsModel) {
    if (limits.replicas < 1) throw new ServiceException("Replicas must be at least 1.");
    const cpuTarget = limits.autoscalingCpuUtilization;
    if (limits.autoscalingEnabled && (cpuTarget < 1 || cpuTarget > 100))
        throw new ServiceException("Target CPU must be between 1 and 100.");
}

/** A typed command replaces a list command; the unchanged text keeps whichever the App has. */
function commandChange(existingApp: App, typed: string | null | undefined) {
    const command = typed?.trim() ?? "";
    if (command === containerCommandText(existingApp)) return {};
    return { containerCommand: command || null, containerEntrypointJson: null };
}

function containerConfigChange(existingApp: App, data: z.output<typeof appContainerConfigZodModel>) {
    return {
        ...existingApp,
        ...commandChange(existingApp, data.containerCommand),
        containerArgs: data.containerArgs?.length ? JSON.stringify(data.containerArgs.map((arg) => arg.value)) : null,
        securityContextRunAsUser: data.securityContextRunAsUser ?? null,
        securityContextRunAsGroup: data.securityContextRunAsGroup ?? null,
        securityContextFsGroup: data.securityContextFsGroup ?? null,
        securityContextPrivileged: data.securityContextPrivileged ?? false,
        stopSignal: data.stopSignal ?? null,
        stopGracePeriodSeconds: data.stopGracePeriodSeconds ?? null,
        id: existingApp.id,
    };
}

const NO_PROBE = {
    healthCheckCommand: null,
    healthChechHttpGetPath: null,
    healthCheckHttpPort: null,
    healthCheckHttpScheme: null,
    healthCheckHttpHeadersJson: null,
    healthCheckTcpPort: null,
};

const PROBE_FIELDS: Record<HealthCheckModel["probeType"], (check: HealthCheckModel) => Partial<App>> = {
    HTTP: (check) => ({
        healthChechHttpGetPath: check.path || null,
        healthCheckHttpPort: check.httpPort || null,
        healthCheckHttpScheme: check.scheme || null,
        healthCheckHttpHeadersJson: check.headers?.length ? JSON.stringify(check.headers) : null,
    }),
    TCP: (check) => ({ healthCheckTcpPort: check.tcpPort || null }),
    EXEC: (check) => ({ healthCheckCommand: check.execCommand }),
};

function healthCheckChange(check: HealthCheckModel): Partial<App> {
    return {
        healthCheckPeriodSeconds: check.periodSeconds,
        healthCheckStartPeriodSeconds: check.startPeriodSeconds,
        healthCheckStartIntervalSeconds: check.startIntervalSeconds,
        healthCheckTimeoutSeconds: check.timeoutSeconds,
        healthCheckFailureThreshold: check.failureThreshold,
        ...NO_PROBE,
        ...(check.enabled ? PROBE_FIELDS[check.probeType](check) : {}),
    };
}

export const appSettingsRoutes = [
    bind(appSettingsContracts.saveAppSource, async ({ identity: { session }, params, body }) => {
        const existingApp = await appService.getById(params.appId);
        if (existingApp.appType !== "APP" && body.sourceType !== "CONTAINER")
            throw new ServiceException("A database runs from a container image.");
        await sourceSavers[body.sourceType](existingApp, session.organizationId, body);
        await adoptExposedPort(session.organizationId, params.appId);
        return undefined;
    }),
    bind(appSettingsContracts.ensureAppGitSshKey, async ({ params }) => ({
        publicKey: await appGitSshKeyService.ensurePublicKey(params.appId),
    })),
    bind(appSettingsContracts.regenerateAppGitSshKey, async ({ params }) => ({
        publicKey: await appGitSshKeyService.generateOrRegenerate(params.appId),
    })),
    bind(appSettingsContracts.listAppGitBranches, async ({ identity: { session }, params, body }) => {
        if (body.sourceType === "GITHUB") return githubAppService.listBranches(session.organizationId, body);
        const source = await resolveGitConnection(session.organizationId, body);
        return gitService.listRemoteBranches({ id: params.appId, ...source });
    }),
    bind(appSettingsContracts.listAppBranches, ({ identity: { session }, params }) =>
        branchesOf(session.organizationId, params.appId),
    ),
    bind(appSettingsContracts.saveAppBranch, async ({ identity: { session }, params, body }) => {
        const app = await appService.getById(params.appId);
        await checkBranch(session.organizationId, app, body.gitBranch);
        await appService.save({
            id: app.id,
            gitBranch: body.gitBranch,
            rootDirectory: normalizeRootDirectory(body.rootDirectory),
        });
        await adoptExposedPort(session.organizationId, app.id);
        return undefined;
    }),
    bind(appSettingsContracts.listAppGitHubRepositories, ({ identity: { session }, query }) =>
        githubAppService.listRepositories(session.organizationId, query.installationId),
    ),
    bind(appSettingsContracts.detectAppDockerfile, async ({ identity: { session }, params, body }) => {
        const source = await detectionSource(session.organizationId, body);
        return { dockerfilePath: (await gitService.detectDockerfilePath({ id: params.appId, ...source })) ?? null };
    }),
    bind(appSettingsContracts.saveAppBuildConfig, async ({ params, body }) => {
        const app = await appService.getById(params.appId);
        if (app.sourceType === "CONTAINER") throw new ServiceException("Build settings require a Git source.");
        await appService.save(buildConfigChange(params.appId, body));
        return undefined;
    }),
    bind(appSettingsContracts.saveAppGitAutomation, async ({ params, body }) => {
        const app = await appService.getById(params.appId);
        if (app.sourceType !== "GITHUB") throw new ServiceException("Automatic deploys need a GitHub source.");
        if (app.previewSourceAppId) throw new ServiceException("Previews follow their pull request.");
        await appService.save({
            id: params.appId,
            autoDeploy: body.autoDeploy,
            deployTrigger: body.deployTrigger,
            watchPaths: body.deployTrigger === "PUSH" ? toWatchPaths(body.watchPaths) : [],
        });
        return undefined;
    }),
    bind(appSettingsContracts.saveAppPreDeployStep, async ({ params, body }) => {
        await appService.save({
            id: params.appId,
            preDeployCommand: body.preDeployCommand || null,
            preDeployBackup: body.preDeployBackup,
        });
        return undefined;
    }),
    bind(appSettingsContracts.saveAppContainerConfig, async ({ identity, params, body }) => {
        const existingApp = await appService.getById(params.appId);
        if (body.securityContextPrivileged) {
            ensureOrgAdmin(identity);
            // Deploys refuse it, so saving it would only break the next deploy. An App that already is may keep it.
            if (!existingApp.securityContextPrivileged && process.env.FP_ENABLE_PRIVILEGED_APPS !== "true")
                throw new ServiceException("This platform doesn't run privileged Apps.");
        }
        await appService.save(containerConfigChange(existingApp, body));
        return undefined;
    }),
    bind(appSettingsContracts.saveAppResourceLimits, async ({ params, body }) => {
        checkResourceLimits(body);
        await appService.save({ id: params.appId, ...body });
        return undefined;
    }),
    bind(appSettingsContracts.saveAppHealthCheck, async ({ params, body }) => {
        await appService.save({ id: params.appId, ...healthCheckChange(body) });
        return undefined;
    }),
    bind(appSettingsContracts.saveAppPreviews, async ({ params, body }) => {
        await previewDeploymentService.saveSettings(
            params.appId,
            body.previewsEnabled ? body.previewEnvironmentId : null,
        );
        return undefined;
    }),
    bind(appSettingsContracts.saveAppPreviewVariables, async ({ params, body }) => {
        const saved = await appVariablesService.save(params.appId, body, "preview");
        CatchUtils.detach(environmentPreviewService.retryWaiting(params.appId), "[Previews] Retrying waiting previews");
        return saved;
    }),
];
