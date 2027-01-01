import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import type { AppExecutionModel, AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppBuildMethod } from "@/shared/model/app-source-info.model";
import type { BuildJobStatus } from "@/shared/model/build-job";
import { type DeploymentInfoModel, type DeploymentStatus, imageCopyOf } from "@/shared/model/deployment-info.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { required } from "@/shared/utils/required.utils";
import dataAccess from "../adapters/db.client";
import { assertAppSettings } from "../apps/app-settings.utils";
import connectionPoolerService from "../apps/connection-pooler.service";
import databasePasswordService from "../apps/database-password.service";
import { managedPostgresOf, managedPostgresSpec, postgresExtensionImages } from "../apps/managed-postgres.utils";
import { isManagedPostgresImage } from "../apps/postgres-images";
import { ownTlsSpec } from "../apps/public-database.utils";
import buildService from "../builds/build.service";
import registryService from "../builds/registry.service";
import { signalCompute } from "../compute/security-policy.service";
import zeeliVaultLinkService, { type ZeeliVaultDeploymentValues } from "../connections/zeeli-vault-link.service";
import appDomainService from "../domains/app-domain.service";
import certificateService from "../domains/certificate.service";
import { covers } from "../domains/certificate-name.utils";
import cronJobPlacementService from "../runtime/cron-job-placement.service";
import netConfigService from "../runtime/net-config.service";
import rolloutService from "../runtime/rollout.service";
import { appRuntimeSpec, isImageByDigest, type RuntimeSpec, rolloutTiming } from "../runtime/runtime-spec.utils";
import sealedArtifactService from "../runtime/sealed-artifact.service";
import { deploymentSealedBundle } from "../runtime/sealed-bundle.utils";
import volumeService from "../runtime/volume.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { rolloutSignal } from "../signals/rollout.signal";
import { CryptoUtils } from "../utils/crypto.utils";
import { liveChanges } from "../utils/live-changes.utils";
import appDeploymentService from "./app-deployment.service";
import { dlog } from "./deployment-logs.service";
import { assertReferencesResolved, deliveredVariables } from "./deployment-variables.utils";
import preDeployService from "./pre-deploy.service";

const PARALLEL_REQUESTS = 4;
/** The request that waits is answered by then; its rollout goes on, such as while an image arrives on a slow link. */
const WAIT_FOR_ROLLOUT_MS = 15 * 60_000;
/** One that ran was replaced by a newer one, so it reads as replaced, like one superseded before it ran. */
const REQUEST_STATUS: Record<string, DeploymentStatus> = {
    PENDING: "PENDING",
    BUILDING: "BUILDING",
    DEPLOYING: "DEPLOYING",
    APPLIED: "SHUTDOWN",
    SUPERSEDED: "SHUTDOWN",
    CANCELLED: "CANCELLED",
    ERROR: "ERROR",
};

class DeploymentService {
    async validateDeployment(app: AppExtendedModel) {
        if (app.securityContextPrivileged && process.env.FP_ENABLE_PRIVILEGED_APPS !== "true") {
            throw new ServiceException(
                "Privileged Apps are disabled. The platform operator must explicitly enable FP_ENABLE_PRIVILEGED_APPS.",
            );
        }
        // Saving checks the same rules; a snapshot written before a rule existed is checked again here.
        assertAppSettings(app);
    }

    /**
     * A Deployment ends as DEPLOYING here; the worker carries out its rollout. `buildDigest` is the image its build
     * recorded, for an App that builds.
     */
    async createDeployment(deploymentId: string, app: AppExecutionModel, buildDigest?: string) {
        await this.validateDeployment(app);
        const vault = await zeeliVaultLinkService.valuesForDeployment(deploymentId, app);
        await dlog(deploymentId, `Starting deployment of container...`);
        // A build's image is pulled from the Compute's registry, with its pull credential in the sealed bundle.
        const pull = buildDigest ? await registryService.pullCredential(app.environment.computeId) : undefined;
        await this.sealVariables(deploymentId, app, vault, pull);
        const image = buildDigest ? registryService.imageOf(app.id, buildDigest) : required(app.containerImageSource);
        const spec = await this.saveRuntimeSpec(deploymentId, app, image);
        await volumeService.prepareDeploy(app.id);
        if (app.preDeployCommand?.trim()) await preDeployService.run(deploymentId, app);
        // The running database takes a changed password before it is replaced, as it reads the variable only once.
        await databasePasswordService.follow(deploymentId, app);
        await rolloutService.open(deploymentId, app.id, {
            ...rolloutTiming(app, spec),
            ...autoscaleOf(app),
            replicas: await replicasOf(app),
        });
        // Its private address and names reach every Server of the Compute.
        await netConfigService.publishForEnvironment(app.environmentId);
        // A pooled database's pooler takes the deploy's settings, beside it; the database's rollout never waits for it.
        if (app.appType === "POSTGRES" && app.connectionPooling) await connectionPoolerService.reconcile(app);
        await dlog(deploymentId, `Deployment applied`);
    }

    /** A Server runs an image only by its digest, so an image not pinned to one fails here. */
    private async saveRuntimeSpec(deploymentId: string, app: AppExecutionModel, image: string) {
        if (!isImageByDigest(image))
            throw new DeploymentFailedException(
                `${image} is not pinned to a digest, so a Server cannot run it. Deploy again once its registry answers.`,
                "IMAGE",
            );
        const base = appRuntimeSpec(app, image, await volumeService.specVolumes(app.appVolumes));
        const postgres = await this.managedPostgres(app);
        const spec = postgres ? managedPostgresSpec(base, postgres) : await this.ownTls(deploymentId, app, base);
        await workloadDesiredService.saveSpec(deploymentId, spec);
        if (postgres) {
            // A restore, a move or a Server's loss mounts the same set again.
            await dataAccess.client.appDeployment.update({
                where: { id: deploymentId },
                data: { postgresMajor: postgres.major, postgresExtensions: postgres.extensions },
            });
            await dlog(
                deploymentId,
                `PostgreSQL ${postgres.major}${postgres.extensions.length ? ` with ${postgres.extensions.join(", ")}` : ""}.`,
            );
        }
        return spec;
    }

    /**
     * A public MySQL or MariaDB serves the Compute's certificate itself, which the Agent writes into its container; it
     * cannot start without one, so a Compute whose certificate is still being issued fails the deploy with a sentence.
     */
    private async ownTls(deploymentId: string, app: AppExecutionModel, base: RuntimeSpec): Promise<RuntimeSpec> {
        const spec = ownTlsSpec(base, app);
        if (!spec.certificate || !app.publicDomain) return spec;
        const hostname = app.publicDomain;
        const issued = await certificateService.issuedFor(app.environment.computeId);
        if (!issued.some(({ names }) => covers(names, hostname)))
            throw new DeploymentFailedException(
                "The Compute's certificate is still being issued. Deploy again in a minute.",
            );
        await dlog(deploymentId, "Serves the Compute's certificate for public access over TLS.");
        return spec;
    }

    /**
     * What its Servers pull from the Compute's registry, none for any other App. The worker copies them there before
     * the Deployment goes on (DeploymentImageCopyService).
     */
    async postgresImagesOf(app: AppExecutionModel): Promise<string[]> {
        const postgres = await this.managedPostgres(app);
        return postgres ? [required(app.containerImageSource), ...postgresExtensionImages(postgres)] : [];
    }

    /**
     * The snapshot's, with the ones enabled since, so rolling back past an extension's enabling keeps it mounted for
     * the databases that created it.
     */
    private async managedPostgres(app: AppExecutionModel) {
        if (!isManagedPostgresImage(app.containerImageSource)) return undefined;
        const current = await dataAccess.client.app.findUnique({
            where: { id: app.id },
            select: { postgresExtensions: true },
        });
        return managedPostgresOf({
            ...app,
            postgresExtensions: [...app.postgresExtensions, ...(current?.postgresExtensions ?? [])],
        });
    }

    /** Logs names, never values. */
    private async sealVariables(
        deploymentId: string,
        app: AppExecutionModel,
        vault?: ZeeliVaultDeploymentValues,
        computeRegistry?: SealedBundle["registry"],
    ) {
        const resolved = deliveredVariables(app, vault?.values);
        assertReferencesResolved(resolved);
        const { variables, missing, overridden } = resolved;
        await this.storeProtectionPasswords(deploymentId, app, variables);
        if (vault) {
            const source = `Zeeli Vault version ${vault.version} (${vault.projectName} / ${vault.environmentName})`;
            await dlog(deploymentId, `Read ${Object.keys(vault.values).length} variables from ${source}.`);
        }
        if (overridden.length > 0) {
            await dlog(deploymentId, `App variables replace these Zeeli Vault variables: ${overridden.join(", ")}.`);
        }
        for (const name of missing) {
            await dlog(
                deploymentId,
                `[WARN] environment.${name} is referenced but not set in this Environment. Using an empty value.`,
            );
        }
        const sealed = await sealedArtifactService.sealDeployment(
            deploymentId,
            app.environment.computeId,
            deploymentSealedBundle(app, variables, computeRegistry),
        );
        if (sealed.size > 0) await dlog(deploymentId, `Sealed the variables to ${sealed.size} Servers.`);
        await dlog(deploymentId, `Configured ${Object.keys(variables).length} Env Variables.`);
    }

    /**
     * A password from fastploy.yaml is a variable's value, read at every Deployment and kept with its credential,
     * so every proxy document between Deployments carries the same one. A variable without a value fails the
     * Deployment before it rolls out instead of opening the App.
     */
    private async storeProtectionPasswords(
        deploymentId: string,
        app: AppExecutionModel,
        variables: Record<string, string>,
    ) {
        if (app.protection !== "PASSWORD") return;
        const changed = app.appBasicAuths.flatMap(({ id, passwordVariable, password }) => {
            if (!passwordVariable) return [];
            const value = variables[passwordVariable];
            if (!value)
                throw new DeploymentFailedException(
                    `Password protection reads ${passwordVariable}, which has no value. Set it, then deploy again.`,
                );
            return value === password ? [] : [{ id, passwordVariable, value }];
        });
        if (changed.length === 0) return;
        try {
            await mapConcurrent(changed, PARALLEL_REQUESTS, async ({ id, passwordVariable, value }) => {
                await dataAccess.client.appBasicAuth.updateMany({
                    where: { id },
                    data: { password: CryptoUtils.encrypt(value) },
                });
                await dlog(deploymentId, `Set the protection password from ${passwordVariable}.`);
            });
            // The proxy takes the new password from the Servers' next document.
            await signalCompute(app.environment.computeId);
        } finally {
            liveChanges.publish({ topic: "app", id: app.id });
        }
    }

    /** Deploys leave it at zero Replicas and its Scheduled jobs pause until someone starts it. */
    async stopApp(app: AppExtendedModel) {
        await appDeploymentService.withAppLock(app.id, async () => {
            try {
                await rolloutService.stopAll(app.id, { appStopped: true });
            } finally {
                liveChanges.publish({ topic: "app", id: app.id });
            }
        });
        backupStateChanged(app);
        await appDomainService.appStopped(app);
        // Its Cron jobs' Servers stop firing them.
        await cronJobPlacementService.reconcileForApp(app.id);
    }

    /** The time it was stopped goes with the Stop it dated. */
    private async saveRunning(appId: string) {
        try {
            await dataAccess.client.app.update({
                where: { id: appId },
                data: { desiredState: "RUNNING", stoppedAt: null },
            });
        } finally {
            liveChanges.publish({ topic: "app", id: appId });
        }
    }

    /** Returns once they are available, or throws why they are not. */
    async startApp(app: AppExtendedModel) {
        await appDeploymentService.withMutableApp(app.id, async () => {
            await this.saveRunning(app.id);
            backupStateChanged(app);
            await cronJobPlacementService.reconcileForApp(app.id);
            const { rolloutId } = await this.rollOutAgain({ ...app, desiredState: "RUNNING" }, "START");
            await appDomainService.appStarting(app);
            try {
                await this.waitForRollout(rolloutId);
            } catch (error) {
                // A failed Start's domains read what fits now, not Starting until the minute's reconcile.
                await appDomainService.syncWaitingForApp(app.id);
                throw error;
            }
        });
    }

    /** Each new Replica is available before an old one stops. Returns the Deployment ID the Replicas run. */
    async restartApp(app: AppExtendedModel, wait = true) {
        return appDeploymentService.withMutableApp(app.id, async () => {
            const { deploymentId, rolloutId } = await this.rollOutAgain(app);
            if (wait) await this.waitForRollout(rolloutId);
            return deploymentId;
        });
    }

    /** The request stays open until that rollout ends, so it says how this attempt ended. */
    private async rollOutAgain(app: AppExtendedModel, reason: RolloutReason = "RESTART") {
        const running = (await rolloutService.runningRollouts([app.id])).get(app.id);
        const spec = running && (await workloadDesiredService.specOf(running.deploymentId));
        if (!running || !spec)
            throw new ServiceException("This app has not been deployed yet. Please deploy it first.");
        const { deploymentId } = running;
        await appDeploymentService.reopenRollout(app.id, deploymentId);
        const rolloutId = await rolloutService.open(deploymentId, app.id, {
            ...rolloutTiming(app, spec),
            ...autoscaleOf(app),
            replicas: await replicasOf(app, reason),
        });
        await rolloutSignal.publish({ appId: app.id, deploymentId });
        return { deploymentId, rolloutId };
    }

    private async waitForRollout(rolloutId: string) {
        const ended = await rolloutService.waitForEnd(rolloutId, WAIT_FOR_ROLLOUT_MS);
        if (ended.status === "ERROR") throw new ServiceException(ended.errorMessage ?? "The Replicas did not start.");
    }

    async getDeploymentHistory(
        appId: string,
        /** A Deployment to list even when it is older than the recent requests. */
        deploymentId?: string,
    ): Promise<DeploymentInfoModel[]> {
        const [builds, requests, rolledOut] = await Promise.all([
            this.buildsOf(appId),
            appDeploymentService.getRecentRequests(appId, deploymentId),
            this.rolledOut(appId),
        ]);
        // A build stays listed on its own while it runs, failed, or its Deployment has not rolled out yet.
        const fromBuilds: DeploymentInfoModel[] = builds
            .filter(
                (build) =>
                    ["RUNNING", "PENDING", "FAILED", "UNKNOWN"].includes(build.status) ||
                    !rolledOut.rollouts.has(build.deploymentId),
            )
            .map((build) => ({
                rolloutId: undefined,
                createdAt: required(build.startTime),
                buildJobName: required(build.name),
                status: build.deploymentFailed ? "ERROR" : this.mapBuildStatusToDeploymentStatus(build.status),
                gitCommit: build.gitCommit,
                gitCommitMessage: build.gitCommitMessage,
                deploymentId: build.deploymentId,
                buildMethod: build.buildMethod,
            }));
        const buildMethods = new Map(builds.map((build) => [build.deploymentId, build.buildMethod]));
        const listed = new Set(fromBuilds.map((entry) => entry.deploymentId));
        const revisions = [
            ...fromBuilds,
            ...requests
                .filter((request) => !listed.has(request.id))
                .map((request) => historyEntry(request, rolledOut, buildMethods.get(request.id))),
        ];
        // Keyed by build and Deployment: a rollback, or a deploy that reuses an image, names a build it did not run.
        const buildSecondsByName = new Map(
            builds.flatMap((build) =>
                build.startTime && build.completionTime
                    ? [
                          [
                              `${build.name} ${build.deploymentId}`,
                              Math.round(
                                  (new Date(build.completionTime).getTime() - new Date(build.startTime).getTime()) /
                                      1000,
                              ),
                          ] as const,
                      ]
                    : [],
            ),
        );
        const records = await appDeploymentService.getRecords(
            appId,
            revisions.map(({ deploymentId }) => deploymentId),
        );
        // Newest first; a cancel and the rollback it starts may share a time, and the request's own time tells them
        // apart.
        const requestedAt = (entry: DeploymentInfoModel) =>
            (records.get(entry.deploymentId)?.requestedAt ?? entry.createdAt).getTime();
        const newestFirst = (a: DeploymentInfoModel, b: DeploymentInfoModel) =>
            b.createdAt.getTime() - a.createdAt.getTime() || requestedAt(b) - requestedAt(a);
        const history = revisions.map((entry) => {
            const record = records.get(entry.deploymentId);
            // A build's entry says how the build went; the record says how its Deployment ended.
            const failed = record?.status === "ERROR";
            const cancelled = record?.status === "CANCELLED";
            return {
                ...entry,
                status: failed ? ("ERROR" as const) : cancelled ? ("CANCELLED" as const) : entry.status,
                errorMessage: failed ? (record.errorMessage ?? entry.errorMessage) : entry.errorMessage,
                failedStage: failed ? record.failedStage : undefined,
                buildSeconds: buildSecondsByName.get(`${entry.buildJobName} ${entry.deploymentId}`),
                image: record?.image,
                imageDigest: record?.imageDigest,
                vault: record?.vault,
                trigger: record?.trigger,
                triggeredBy: record?.triggeredBy,
                cancelledBy: record?.cancelledBy,
            };
        });
        return history.toSorted(newestFirst);
    }
    async getDeploymentHistoryEntryById(appId: string, deploymentId: string): Promise<DeploymentInfoModel | undefined> {
        // A Deployment with a request is always found, also before it has a rollout or a Build.
        const deployments = await this.getDeploymentHistory(appId, deploymentId);
        return deployments.find((deployment) => deployment.deploymentId === deploymentId);
    }
    /** An App that deploys an image builds none. */
    private async buildsOf(appId: string) {
        const app = await dataAccess.client.app.findUnique({ where: { id: appId }, select: { sourceType: true } });
        return app?.sourceType === "CONTAINER" ? [] : buildService.getBuildsForApp(appId);
    }

    private async rolledOut(appId: string): Promise<RolledOut> {
        const [rows, running, app] = await Promise.all([
            dataAccess.client.rollout.findMany({
                where: { appId },
                orderBy: { startedAt: "desc" },
                select: { id: true, deploymentId: true, startedAt: true },
            }),
            rolloutService.runningRollouts([appId]),
            dataAccess.client.app.findUnique({ where: { id: appId }, select: { desiredState: true } }),
        ]);
        return {
            rollouts: new Map(rows.map((rollout) => [rollout.deploymentId, rollout])),
            runningDeploymentId: app?.desiredState === "STOPPED" ? undefined : running.get(appId)?.deploymentId,
        };
    }

    mapBuildStatusToDeploymentStatus(buildJobStatus?: BuildJobStatus) {
        const map = new Map<BuildJobStatus, DeploymentStatus>([
            ["UNKNOWN", "UNKNOWN"],
            ["RUNNING", "BUILDING"],
            ["FAILED", "ERROR"],
            ["PENDING", "PENDING"],
            ["SUCCEEDED", "DEPLOYING"],
        ]);
        return map.get(buildJobStatus ?? "UNKNOWN") ?? "UNKNOWN";
    }
}

type RolledOut = {
    rollouts: Map<string, { id: string; startedAt: Date }>;
    runningDeploymentId?: string;
};

/**
 * One that ran reads as deployed while the App runs it and as shut down once another replaced it; `rolloutId` says it
 * reached the rollout.
 */
function historyEntry(
    request: Awaited<ReturnType<typeof appDeploymentService.getRecentRequests>>[number],
    rolledOut: RolledOut,
    buildMethod?: AppBuildMethod,
): DeploymentInfoModel {
    const rollout = rolledOut.rollouts.get(request.id);
    const runs = request.status === "APPLIED" && rolledOut.runningDeploymentId === request.id;
    return {
        rolloutId: rollout?.id,
        createdAt: rollout?.startedAt ?? request.createdAt,
        buildJobName: request.buildJobName ?? undefined,
        status: runs ? "DEPLOYED" : (REQUEST_STATUS[request.status] ?? "ERROR"),
        gitCommit: request.gitCommitHash ?? undefined,
        gitCommitMessage: request.gitCommitMessage ?? undefined,
        deploymentId: request.id,
        buildMethod,
        imageCopy: imageCopyOf(request),
        reusedImage: request.imageReusedAt !== null,
    };
}

type RolloutReason = "DEPLOY" | "RESTART" | "START";

/**
 * An autoscaled App starts at its minimum, and a deploy or restart keeps the count it runs, within its range. An App
 * read from the database carries its state; one assembled elsewhere is looked up.
 */
async function replicasOf(
    app: Pick<
        AppExecutionModel,
        "id" | "desiredState" | "autoscalingEnabled" | "autoscalingMinReplicas" | "autoscalingMaxReplicas" | "replicas"
    >,
    reason: RolloutReason = "DEPLOY",
) {
    const row = await dataAccess.client.app.findUnique({
        where: { id: app.id },
        select: { desiredState: true, liveReplicas: true },
    });
    if ((app.desiredState ?? row?.desiredState) === "STOPPED") return 0;
    if (!app.autoscalingEnabled) return app.replicas;
    const min = app.autoscalingMinReplicas;
    const live = reason === "START" ? 0 : (row?.liveReplicas ?? 0);
    return Math.min(app.autoscalingMaxReplicas, Math.max(min, live));
}

/**
 * From the App's settings as the rollout opens, so a saved change waits for the next deploy like every other Scale
 * setting.
 */
function autoscaleOf(
    app: Pick<
        AppExecutionModel,
        "autoscalingEnabled" | "autoscalingMinReplicas" | "autoscalingMaxReplicas" | "autoscalingCpuUtilization"
    >,
) {
    if (!app.autoscalingEnabled)
        return { autoscaleMinReplicas: null, autoscaleMaxReplicas: null, autoscaleCpuPercent: null };
    return {
        autoscaleMinReplicas: app.autoscalingMinReplicas,
        autoscaleMaxReplicas: app.autoscalingMaxReplicas,
        autoscaleCpuPercent: app.autoscalingCpuUtilization,
    };
}

function backupStateChanged(app: AppExtendedModel) {
    if (app.appType !== "APP")
        liveChanges.publish({ topic: "backup", id: app.id, appId: app.id, organizationId: app.project.organizationId });
}

const deploymentService = new DeploymentService();
export default deploymentService;
