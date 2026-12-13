import { randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { dateFormat } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import type { AppExecutionModel, AppExtendedModel } from "@/shared/model/app-extended.model";
import { type AppBuildMethod, toBuildMethod } from "@/shared/model/app-source-info.model";
import type { BuildJobModel, BuildJobStatus } from "@/shared/model/build-job";
import type { GlobalBuildJobModel } from "@/shared/model/global-build-job.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import { Constants } from "../../shared/utils/constants";
import dataAccess from "../adapters/db.client";
import computeSettingService from "../compute/compute-setting.service";
import zeeliVaultLinkService from "../connections/zeeli-vault-link.service";
import appDeploymentService from "../deployments/app-deployment.service";
import { dlog } from "../deployments/deployment-logs.service";
import {
    assertReferencesResolved,
    buildVariablesOf,
    deliveredVariables,
} from "../deployments/deployment-variables.utils";
import { ParamService } from "../platform/param.service";
import type { EnvVariables } from "../utils/env-var.utils";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { appBuildConfigFingerprint } from "./app-build-config.utils";
import buildQueueService from "./build-queue.service";
import { buildScript, prepareScript } from "./build-script.utils";
import gitService from "./git.service";
import registryService, { type BuiltImage } from "./registry.service";

/** Names its containers on its Server and tags its image. */
const newBuildName = () => `b${randomBytes(6).toString("hex")}`;

const LISTED_BUILDS = 200;

/**
 * One Deployment at a time, across the API's process, which deploys, and the worker's, which builds pushes and
 * previews.
 */
const buildStarts = new KeyedQueue("fastploy:build-start");

/**
 * The build's name, the commit and its message, the image's digest once there is one, and the fingerprint. The name is
 * null while the Deployment waits for another App's build of the same image, and there is no fingerprint when the
 * Deployment already recorded it, or runs a rollback's image. The last is true when the image is an earlier build's.
 */
type BuildOutcome = [string | null, string, string, string | null, string?, boolean?];

/** The Compute's registry holds their images too. */
function otherAppsOnCompute(app: AppExecutionModel) {
    return {
        appId: { not: app.id },
        app: {
            project: { organizationId: app.project.organizationId },
            environment: { computeId: app.environment.computeId },
        },
    } satisfies Prisma.AppDeploymentWhereInput;
}

const buildOwnerSelect = {
    app: { select: { name: true, environment: { select: { name: true } } } },
} satisfies Prisma.AppDeploymentSelect;

function builtByLabel({ app }: Prisma.AppDeploymentGetPayload<{ select: typeof buildOwnerSelect }>) {
    return `${app.name} in ${environmentLabel(app.environment.name)}`;
}

/** One still building, or failed at it, has no image, and one without a recorded digest can't be told from another. */
function finishedBuild(commit: string, fingerprint: string) {
    return {
        gitCommitHash: commit,
        buildFingerprint: fingerprint,
        buildJobName: { not: null },
        buildDigest: { not: null },
        status: { notIn: ["PENDING", "BUILDING"] },
        OR: [{ failedStage: null }, { failedStage: { not: "BUILD" } }],
    } satisfies Prisma.AppDeploymentWhereInput;
}

function builtImageOf(
    build: { buildJobName?: string | null; buildDigest?: string | null } | null | undefined,
): BuiltImage | undefined {
    if (!build?.buildJobName || !build.buildDigest) return undefined;
    return { tag: build.buildJobName, digest: build.buildDigest };
}

/** By name only: never a value. */
function buildVariablesLog(names: string[]) {
    if (names.length === 0) return "The build reads no variables. Mark a variable Used at build if the build needs it.";
    const counted = names.length === 1 ? "1 variable" : `${names.length} variables`;
    return `The build reads ${counted}: ${[...names].sort().join(", ")}. Other variables reach the App only when it runs.`;
}

function buildPlanLog(buildMethod: AppBuildMethod, app: AppExtendedModel) {
    if (buildMethod === "DOCKERFILE") return `Dockerfile path: ${app.dockerfilePath || "./Dockerfile"}`;
    if (buildMethod === "RAILPACK") return "Building automatically.";
    return `Building the Dockerfile in ${app.rootDirectory || "the repository root"} if there is one, otherwise automatically.`;
}

class BuildService {
    async buildApp(
        deploymentId: string,
        app: AppExecutionModel,
        forceBuild: boolean = false,
        revision?: {
            gitCommitHash: string | null;
            gitCommitMessage: string | null;
            buildJobName?: string | null;
            buildDigest?: string | null;
            pin: (hash: string, message: string) => Promise<void>;
        },
    ): Promise<BuildOutcome> {
        const buildsForApp = await this.getBuildsForApp(app.id);
        const own = await this.ownBuild(deploymentId, app, buildsForApp, revision);
        if (own) return own;
        const buildMethod = this.getBuildMethod(app);
        await dlog(deploymentId, `Trying to clone repository...`);
        const { latestRemoteGitHash, latestRemoteGitCommitMessage } = revision?.gitCommitHash
            ? {
                  latestRemoteGitHash: revision.gitCommitHash,
                  latestRemoteGitCommitMessage: revision.gitCommitMessage ?? "",
              }
            : await gitService.openGitContext(app, async (ctx) => {
                  if (buildMethod === "DOCKERFILE") {
                      await ctx.checkIfDockerfileExists();
                  }
                  const { hash, message } = await ctx.latestCommit();
                  return {
                      latestRemoteGitHash: hash,
                      latestRemoteGitCommitMessage: message,
                  };
              });
        await revision?.pin(latestRemoteGitHash, latestRemoteGitCommitMessage);
        await dlog(deploymentId, `Cloned repository successfully`);
        await dlog(deploymentId, `Latest remote git hash: ${latestRemoteGitHash}`);
        // The build reads its build variables from what the Deployment will run with, Zeeli Vault values included;
        // reading them here pins their version, so the rollout after the build delivers the same values.
        const vault = await zeeliVaultLinkService.valuesForDeployment(deploymentId, app);
        const resolved = deliveredVariables(app, vault?.values);
        assertReferencesResolved(resolved);
        const variables = buildVariablesOf(app, resolved.variables);
        // Any earlier build of this commit with the same build settings and build variables can be reused, which
        // makes a change to a variable only the running App reads, a rollback to an older commit, or a promotion
        // from Staging take seconds.
        const fingerprint = appBuildConfigFingerprint(app, variables);
        // Only an App's latest request ever runs: a build still queued or running for an older one would only
        // hold the Compute's build queue, also for the build this request may wait for.
        await Promise.all(
            buildsForApp
                .filter(
                    (build) =>
                        build.deploymentId !== deploymentId &&
                        (build.status === "RUNNING" || build.status === "PENDING"),
                )
                .map((build) => buildQueueService.cancel(build.deploymentId)),
        );
        // Deployments that start together, such as Staging's and Production's for one push, take turns here, so the
        // second finds the build the first started and waits for it.
        const turn = `${app.environment.computeId}:${latestRemoteGitHash}:${fingerprint}`;
        return buildStarts.run(turn, async () => {
            const reused = forceBuild
                ? undefined
                : await this.existingBuild(deploymentId, app, latestRemoteGitHash, fingerprint);
            if (reused)
                return [
                    reused.tag,
                    latestRemoteGitHash,
                    latestRemoteGitCommitMessage,
                    reused.digest,
                    fingerprint,
                    reused.tag !== null,
                ];
            return this.queueBuild(deploymentId, app, latestRemoteGitHash, latestRemoteGitCommitMessage, {
                variables,
                fingerprint,
            });
        });
    }
    private async existingBuild(deploymentId: string, app: AppExecutionModel, commit: string, fingerprint: string) {
        const image =
            (await this.reusableBuild(deploymentId, app, commit, fingerprint)) ??
            (await this.copiedBuild(deploymentId, app, commit, fingerprint));
        if (image) return image;
        if (await this.awaitedBuild(deploymentId, app, commit, fingerprint)) return { tag: null, digest: null };
        return undefined;
    }
    /**
     * Its Deployment may still read PENDING: it records the build as soon as the Job exists. Once it ends,
     * AppService.resumeBuildWaiters runs this Deployment again, which copies that image or builds. A Deployment that
     * waits has no build Job, so no two wait for each other.
     */
    private async awaitedBuild(deploymentId: string, app: AppExecutionModel, commit: string, fingerprint: string) {
        const source = await dataAccess.client.appDeployment.findFirst({
            where: {
                ...otherAppsOnCompute(app),
                gitCommitHash: commit,
                buildFingerprint: fingerprint,
                buildJobName: { not: null },
                status: { in: ["PENDING", "BUILDING"] },
            },
            orderBy: { sequence: "asc" },
            select: { id: true, ...buildOwnerSelect },
        });
        if (!source) return false;
        await appDeploymentService.waitForBuild(deploymentId, source.id);
        await dlog(
            deploymentId,
            `${builtByLabel(source)} is building ${commit.slice(0, 7)} with the same build inputs. Waiting for that build instead of building again.`,
        );
        return true;
    }
    /** However long ago its Job ended; Deployments whose build never finished are skipped. */
    private async reusableBuild(
        deploymentId: string,
        app: AppExecutionModel,
        commit: string,
        fingerprint: string,
    ): Promise<BuiltImage | undefined> {
        const earlier = await dataAccess.client.appDeployment.findFirst({
            where: { appId: app.id, id: { not: deploymentId }, ...finishedBuild(commit, fingerprint) },
            orderBy: { sequence: "desc" },
            select: { buildJobName: true, buildDigest: true },
        });
        const image = builtImageOf(earlier);
        if (!image) return undefined;
        if (!(await registryService.holdsBuild(app.environment.computeId, app.id, image))) {
            await dlog(deploymentId, `The image from ${image.tag} is no longer in the registry.`);
            return undefined;
        }
        await dlog(
            deploymentId,
            `Commit ${commit.slice(0, 7)} was already built by ${image.tag} with the same build settings and build variables. Reusing its image.`,
        );
        return image;
    }
    /**
     * A Compute's registry holds only its own Apps' images, and the fingerprint covers the repository, so equal inputs
     * built the same image. A failed copy only means building.
     */
    private async copiedBuild(
        deploymentId: string,
        app: AppExecutionModel,
        commit: string,
        fingerprint: string,
    ): Promise<BuiltImage | undefined> {
        const source = await dataAccess.client.appDeployment.findFirst({
            where: { ...otherAppsOnCompute(app), ...finishedBuild(commit, fingerprint) },
            orderBy: { sequence: "desc" },
            select: { appId: true, buildJobName: true, buildDigest: true, createdAt: true, ...buildOwnerSelect },
        });
        const image = builtImageOf(source);
        if (!source || !image) return undefined;
        const { computeId } = app.environment;
        if (!(await registryService.holdsBuild(computeId, source.appId, image))) return undefined;
        const copy = { tag: newBuildName(), digest: image.digest };
        const builtBy = builtByLabel(source);
        try {
            await registryService.takeTurn(computeId, async () => {
                await registryService.copyImage(
                    computeId,
                    { appId: source.appId, digest: image.digest },
                    { appId: app.id, tag: copy.tag },
                );
                // Before the turn ends: registry cleanup keeps a tag only while a Deployment names it.
                await appDeploymentService.recordBuild(deploymentId, copy, fingerprint, true);
            });
        } catch (error) {
            console.warn(`[Build] Copying the image ${image.tag} of App ${source.appId} failed.`, error);
            await dlog(deploymentId, `Could not copy the image ${builtBy} built for this commit. Building it.`);
            return undefined;
        }
        await dlog(
            deploymentId,
            `Reused the image ${builtBy} built for ${commit.slice(0, 7)} at ${dateFormat("UTC").formatDateTime(source.createdAt)}; no build.`,
        );
        return copy;
    }
    /** Without that image, the commit builds again and the log says so. */
    private async ownBuild(
        deploymentId: string,
        app: AppExecutionModel,
        buildsForApp: BuildJobModel[],
        revision?: {
            gitCommitHash: string | null;
            gitCommitMessage: string | null;
            buildJobName?: string | null;
            buildDigest?: string | null;
        },
    ): Promise<BuildOutcome | undefined> {
        const existing = buildsForApp.find((job) => job.deploymentId === deploymentId);
        if (existing) {
            if (existing.status === "FAILED")
                throw new DeploymentFailedException(
                    "This deployment's build failed. Start a new deployment to retry.",
                    "BUILD",
                );
            return [
                existing.name,
                existing.gitCommit,
                existing.gitCommitMessage ?? "",
                existing.status === "SUCCEEDED" ? (revision?.buildDigest ?? null) : null,
            ];
        }
        const { buildJobName, gitCommitHash } = revision ?? {};
        if (!buildJobName || !gitCommitHash) return undefined;
        const image = builtImageOf(revision);
        if (image && (await registryService.holdsBuild(app.environment.computeId, app.id, image))) {
            await dlog(
                deploymentId,
                `Running the image of build ${buildJobName} (commit ${gitCommitHash.slice(0, 7)}).`,
            );
            return [image.tag, gitCommitHash, revision?.gitCommitMessage ?? "", image.digest, undefined, true];
        }
        await appDeploymentService.forgetImageReuse(deploymentId);
        await dlog(
            deploymentId,
            `The image of build ${buildJobName} is no longer in the registry, so commit ${gitCommitHash.slice(0, 7)} builds again.`,
        );
        return undefined;
    }
    private async queueBuild(
        deploymentId: string,
        app: AppExecutionModel,
        latestRemoteGitHash: string,
        latestRemoteGitCommitMessage: string,
        { variables, fingerprint }: { variables: EnvVariables; fingerprint: string },
    ): Promise<BuildOutcome> {
        const buildName = newBuildName();
        const buildMethod = this.getBuildMethod(app);
        const { computeId } = app.environment;
        await this.assertBuildServer(deploymentId, computeId);
        await dlog(deploymentId, buildPlanLog(buildMethod, app));
        await dlog(deploymentId, buildVariablesLog(Object.keys(variables)));
        const scripted = {
            app,
            method: buildMethod,
            buildName,
            registryHost: await registryService.registryHostOf(computeId),
            fingerprint,
            variableNames: Object.keys(variables),
        };
        await buildQueueService.enqueue(deploymentId, computeId, {
            name: buildName,
            method: buildMethod,
            fingerprint,
            plan: {
                organizationId: app.project.organizationId,
                git: { url: app.gitUrl ?? "", branch: app.gitBranch || "main", commit: latestRemoteGitHash },
                source: {
                    sourceType: app.sourceType,
                    gitUrl: app.gitUrl,
                    gitUsername: app.gitUsername,
                    gitToken: app.gitToken,
                    gitConnectionId: app.gitConnectionId,
                    githubAppInstallationId: app.githubAppInstallationId,
                    githubRepositoryId: app.githubRepositoryId,
                    githubRepositoryOwner: app.githubRepositoryOwner,
                    githubRepositoryName: app.githubRepositoryName,
                },
                prepare: prepareScript(scripted),
                script: buildScript(scripted),
                variables,
            },
        });
        liveChanges.publish({ topic: "build", id: buildName, appId: app.id });
        await dlog(deploymentId, `Build ${buildName} queued.`);
        return [buildName, latestRemoteGitHash, latestRemoteGitCommitMessage, null, fingerprint];
    }
    private getBuildMethod(app: AppExtendedModel): AppBuildMethod {
        return toBuildMethod(app.buildMethod);
    }
    private async assertBuildServer(deploymentId: string, computeId: string) {
        const buildServer = await computeSettingService.getString(computeId, ParamService.BUILD_SERVER);
        if (!buildServer || buildServer === Constants.BUILD_SERVER_AUTOMATIC_VALUE) return;
        const server = await dataAccess.client.computeNode.findFirst({
            where: { computeId, name: buildServer },
            select: { id: true },
        });
        if (!server)
            throw new ServiceException(
                `Configured build Server '${buildServer}' is not available. Please update build settings.`,
            );
        await dlog(deploymentId, `Build Server pinned to: ${buildServer}`);
    }

    async cancelAllBuildsOfApp(appId: string) {
        await buildQueueService.cancelAllForApp(appId);
    }

    async cancelBuild(deploymentId: string) {
        await buildQueueService.cancel(deploymentId);
    }

    async getBuildsForApp(appId: string): Promise<BuildJobModel[]> {
        const rows = await dataAccess.client.appDeployment.findMany({
            where: { appId, buildState: { not: null } },
            orderBy: { buildQueuedAt: "desc" },
            take: LISTED_BUILDS,
            select: buildRowSelect,
        });
        return rows.map(buildJobOf);
    }

    async getAllBuilds(organizationId: string): Promise<GlobalBuildJobModel[]> {
        const rows = await dataAccess.client.appDeployment.findMany({
            where: { buildState: { not: null }, app: { project: { organizationId } } },
            orderBy: { buildQueuedAt: "desc" },
            take: LISTED_BUILDS,
            select: {
                ...buildRowSelect,
                app: {
                    select: {
                        id: true,
                        name: true,
                        projectId: true,
                        environmentId: true,
                        project: { select: { name: true } },
                        environment: { select: { name: true, computeId: true, compute: { select: { name: true } } } },
                    },
                },
            },
        });
        return rows.map((row) => ({
            ...buildJobOf(row),
            appId: row.app.id,
            projectId: row.app.projectId,
            appName: row.app.name,
            projectName: row.app.project.name,
            environmentId: row.app.environmentId,
            environmentName: row.app.environment.name,
            computeId: row.app.environment.computeId,
            computeName: row.app.environment.compute.name,
            orphaned: false,
        }));
    }
}

const buildRowSelect = {
    id: true,
    buildJobName: true,
    buildState: true,
    buildMethod: true,
    buildQueuedAt: true,
    buildStartedAt: true,
    buildFinishedAt: true,
    gitCommitHash: true,
    gitCommitMessage: true,
    status: true,
} satisfies Prisma.AppDeploymentSelect;

/** One waiting in the queue or for its Server is PENDING, a cancelled one FAILED. */
function buildJobOf(row: Prisma.AppDeploymentGetPayload<{ select: typeof buildRowSelect }>): BuildJobModel {
    const status: Record<string, BuildJobStatus> = {
        QUEUED: "PENDING",
        ASSIGNED: "PENDING",
        RUNNING: "RUNNING",
        SUCCEEDED: "SUCCEEDED",
        FAILED: "FAILED",
        CANCELLED: "FAILED",
    };
    return {
        name: row.buildJobName ?? "",
        startTime: row.buildStartedAt ?? row.buildQueuedAt ?? new Date(0),
        completionTime: row.buildFinishedAt ?? undefined,
        status: status[row.buildState ?? ""] ?? "UNKNOWN",
        gitCommit: row.gitCommitHash ?? "",
        gitCommitMessage: row.gitCommitMessage ?? undefined,
        deploymentId: row.id,
        buildMethod: (row.buildMethod as AppBuildMethod | null) ?? undefined,
        // The image built, and the Deployment failed after it, as at its pre-deploy step.
        deploymentFailed: row.buildState === "SUCCEEDED" && row.status === "ERROR",
    };
}

const buildService = new BuildService();
export default buildService;
