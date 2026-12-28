import crypto from "node:crypto";
import { rm } from "node:fs/promises";
import { type App, type AppBasicAuth, type AppFileMount, type AppPort, type AppVolume, Prisma } from "@prisma/client";
import type * as z from "zod";
import { appConfigurationZodModel } from "@/shared/model/app-configuration.model";
import type { AppExecutionModel, AppExtendedModel, AppExtendedSaveModel } from "@/shared/model/app-extended.model";
import { appVolumeWriteZodModel, subItemWriteMeta } from "@/shared/model/app-extended.model";
import type { DeploymentOrigin } from "@/shared/model/deployment-info.model";
import {
    AppBasicAuthModel,
    AppFileMountModel,
    AppModel,
    AppPortModel,
    AppPublicPortModel,
} from "@/shared/model/prisma.model";
import { assignPublicPort, publicPortConflict } from "@/shared/model/public-port-edit.model";
import { ApiNotFoundException, ServiceException, startedAnyway } from "@/shared/model/service.exception.model";
import { trafficSettingsZodModel } from "@/shared/model/traffic-protection.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { withImageOverride } from "@/shared/utils/image-reference.utils";
import { referenceName } from "@/shared/utils/reference-variable.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import { credentialsLeftBehind } from "@/shared/utils/source-credentials.utils";
import dataAccess from "../adapters/db.client";
import backupPolicyRemovalService from "../backups/backup-policy-removal.service";
import buildService from "../builds/build.service";
import registryService from "../builds/registry.service";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import securityActivityService, { type SecurityActor } from "../compute/security-activity.service";
import { signalCompute } from "../compute/security-policy.service";
import containerRegistryConnectionService from "../connections/container-registry-connection.service";
import { withGitSourceCredentials } from "../connections/git-source-credentials";
import appDeploymentService from "../deployments/app-deployment.service";
import deploymentService from "../deployments/deployment.service";
import deploymentLogService, { dlog } from "../deployments/deployment-logs.service";
import imagePullService from "../deployments/image-pull.service";
import serviceVariablesService, { type ServiceDirectory } from "../deployments/service-variables.service";
import cloudflareDomainService from "../domains/cloudflare-domain.service";
import netConfigService from "../runtime/net-config.service";
import placementService from "../runtime/placement.service";
import taskService from "../runtime/task.service";
import volumeService from "../runtime/volume.service";
import { imageCopySignal } from "../signals/image-copy.signal";
import { rolloutSignal } from "../signals/rollout.signal";
import { CryptoUtils } from "../utils/crypto.utils";
import { type EnvVariables, EnvVarUtils } from "../utils/env-var.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { PathUtils } from "../utils/path.utils";
import { type AccessSettings, accessChanges, accessSelect } from "./app-access.utils";
import appGitSshKeyService from "./app-git-ssh-key.service";
import appLogsService from "./app-logs.service";
import { type AppSettings, assertAppSettings, assertVolumeSettings } from "./app-settings.utils";
import appSourceOwnershipService, { type WriteSource } from "./app-source-ownership.service";
import postgresImageMirrorService from "./postgres-image-mirror.service";
import { isManagedPostgresImage, postgresBaseImage } from "./postgres-images";
import publicDatabaseService from "./public-database.service";
import { assertSharedVolume } from "./shared-volume.utils";

type SavedApp = { app: App; projectId: string; organizationId: string };

const APP_PROTECTIONS = ["NONE", "PASSWORD", "TEAM"];

const TRAFFIC_RULE_FIELDS = ["inboundTraffic", "outboundTraffic", "networkPolicyPeerAppIds"] as const;

const UNNAMED_ORIGIN: DeploymentOrigin = { trigger: "deploy", triggeredBy: null };
const DEPLOYMENT_RECOVERY_CONCURRENCY = 4;

/** The migration that introduced it hashes the same way. */
const hashDeployHookId = (deployHookId: string) => crypto.createHash("sha256").update(deployHookId).digest("hex");

class AppService {
    /** A commit that was built before reuses its image, so this takes seconds. */
    async redeployPrevious(appId: string, previousDeploymentId: string, origin: DeploymentOrigin): Promise<string> {
        const deploymentId = crypto.randomUUID();
        await dataAccess.client.$transaction(
            async (tx) => {
                const { image } = await appDeploymentService.reserveRetryInTransaction(
                    tx,
                    appId,
                    previousDeploymentId,
                    deploymentId,
                    origin,
                );
                // An image App keeps the image it went back to, so its next deploy does not bring the other back.
                if (image) await this.keepRolledBackImage(tx, appId, image);
            },
            { timeout: 60_000 },
        );
        liveChanges.publish({ topic: "app", id: appId });
        await this.requestDeploy(appId, false, deploymentId);
        return deploymentId;
    }

    /** Another tag of fastploy.yaml's image may come back; an image from another repository may not. */
    private async keepRolledBackImage(tx: Prisma.TransactionClient, appId: string, image: string) {
        const { sourceType, ...stored } = await tx.app.findUniqueOrThrow({
            where: { id: appId },
            select: { sourceType: true, containerImageSource: true, containerRegistryPassword: true },
        });
        if (sourceType !== "CONTAINER") return;
        await appSourceOwnershipService.assertEditable(tx, appId, { containerImageSource: image });
        const data = { containerImageSource: image };
        await tx.app.update({ where: { id: appId }, data: { ...data, ...credentialsLeftBehind(stored, data) } });
    }

    /** A whole reference must name the App's own repository. */
    async deployImage(
        app: Pick<App, "id" | "sourceType" | "containerImageSource">,
        reference: string,
        origin: DeploymentOrigin,
    ) {
        if (app.sourceType !== "CONTAINER" || !app.containerImageSource)
            throw new ServiceException(
                "Only Apps that deploy a container image accept a tag. Remove the tag to deploy this App as it is.",
            );
        await this.save({ id: app.id, containerImageSource: withImageOverride(app.containerImageSource, reference) });
        return this.requestDeploy(app.id, true, undefined, undefined, origin);
    }

    /**
     * A deploy a person or client waits on. An attempt that may recover leaves the Deployment open for the worker, so
     * it answers that Deployment as started, as any other start; one that cannot succeed throws its reason. The
     * worker's own callers use `buildAndDeploy`, which throws on both so they retry.
     */
    async requestDeploy(...args: Parameters<AppService["buildAndDeploy"]>): Promise<string> {
        return this.buildAndDeploy(...args).catch(startedAnyway);
    }

    async buildAndDeploy(
        appId: string,
        forceBuild: boolean = false,
        requestedDeploymentId?: string,
        revision?: { gitCommitHash: string; gitCommitMessage: string },
        /** A request reserved before, resumed after a restart, keeps its own. */
        origin: DeploymentOrigin = UNNAMED_ORIGIN,
    ) {
        const deploymentId = requestedDeploymentId ?? crypto.randomUUID();
        // A new Deployment runs the newest patch of its database's major; a resumed one keeps its snapshot.
        if (!requestedDeploymentId) await this.refreshPostgresImage(appId);
        await appDeploymentService.reserve(appId, deploymentId, forceBuild, origin, (tx) =>
            this.getExtendedForSnapshot(appId, tx),
        );
        if (revision)
            await appDeploymentService.pinRevision(deploymentId, revision.gitCommitHash, revision.gitCommitMessage);
        let copiesImages = false;
        await appDeploymentService.run(appId, deploymentId, async (snapshot, request) => {
            const app = await this.resolveConnectionCredentials(snapshot);
            await deploymentLogService.setOwnerAppId(deploymentId, appId);
            return deploymentLogService.catchErrosAndLog(deploymentId, async () => {
                if (await this.awaitsImageCopy(deploymentId, app)) {
                    copiesImages = true;
                    return "PENDING";
                }
                await dlog(deploymentId, `Deployment ${deploymentId} for App ${appId}`);
                if (["GITHUB", "GIT", "GIT_SSH"].includes(app.sourceType)) {
                    const [tag, , , digest, fingerprint, reused] = await buildService.buildApp(
                        deploymentId,
                        app,
                        request.forceBuild,
                        {
                            gitCommitHash: request.gitCommitHash,
                            gitCommitMessage: request.gitCommitMessage,
                            buildJobName: request.buildJobName,
                            buildDigest: request.buildDigest,
                            pin: (hash, message) => appDeploymentService.pinRevision(deploymentId, hash, message),
                        },
                    );
                    // buildApp recorded the build it queued, or the other App's build this Deployment waits for.
                    if (!tag || !digest) return "BUILDING";
                    await appDeploymentService.recordBuild(deploymentId, { tag, digest }, fingerprint, reused);
                    await deploymentService.createDeployment(deploymentId, app, digest);
                } else {
                    // The snapshot as stored: which credentials pull the image is decided now, like the digest.
                    const image = await imagePullService.pin(deploymentId, snapshot);
                    await deploymentService.createDeployment(deploymentId, { ...app, containerImageSource: image });
                }
                return "DEPLOYING";
            });
        });
        if (copiesImages) await imageCopySignal.publish({ appId, deploymentId });
        else await rolloutSignal.publish({ appId, deploymentId });
        return deploymentId;
    }

    /**
     * A database whose images its Compute's registry lacks, as after a PostgreSQL release, waits queued while the
     * worker copies them, which takes minutes; the request that deployed it answers at once. One that starts again on
     * the images it runs, as after a move, asks no registry: one that is away would keep it down.
     */
    private async awaitsImageCopy(deploymentId: string, app: AppExecutionModel) {
        if (!isManagedPostgresImage(app.containerImageSource)) return false;
        const images = await deploymentService.postgresImagesOf(app);
        if (await registryService.liveDeploymentRuns(app.id, images)) return false;
        if (await postgresImageMirrorService.copied(app.environment.computeId, images)) return false;
        await appDeploymentService.awaitImageCopy(deploymentId);
        return true;
    }

    /** An App whose image someone replaced with their own keeps it. */
    private async refreshPostgresImage(appId: string) {
        const app = await dataAccess.client.app.findUnique({
            where: { id: appId },
            select: { appType: true, postgresMajor: true, containerImageSource: true },
        });
        if (app?.appType !== "POSTGRES" || app.postgresMajor === null) return;
        if (!isManagedPostgresImage(app.containerImageSource)) return;
        const image = postgresBaseImage(app.postgresMajor);
        if (image === app.containerImageSource) return;
        await dataAccess.client.app.update({ where: { id: appId }, data: { containerImageSource: image } });
    }

    async completeBuild(appId: string, deploymentId: string, buildJobName: string, gitCommitHash?: string) {
        await appDeploymentService.run(appId, deploymentId, async (snapshot, request) => {
            if (request.buildJobName !== buildJobName || request.gitCommitHash !== gitCommitHash) return "BUILDING";
            const { buildDigest } = request;
            if (!buildDigest) throw new ServiceException("The build recorded no image. Deploy again to build it.");
            await dlog(deploymentId, `*************************************`);
            await dlog(deploymentId, ` ✓ Build job completed successfully. `);
            await dlog(deploymentId, `*************************************`);
            await dlog(deploymentId, `Starting deployment with output from build "${buildJobName}"`);
            const app = await this.resolveConnectionCredentials(snapshot);
            await deploymentService.createDeployment(deploymentId, app, buildDigest);
            return "DEPLOYING";
        });
        await rolloutSignal.publish({ appId, deploymentId });
        await this.resumeBuildWaiters({ buildWaitsForId: deploymentId });
    }

    async failBuild(appId: string, deploymentId: string, buildJobName: string, reason: string) {
        await appDeploymentService.failBuild(appId, deploymentId, buildJobName, reason);
        await this.resumeBuildWaiters({ buildWaitsForId: deploymentId });
    }

    /** They copy its image, or build themselves when it failed or was cancelled. */
    async resumeBuildWaiters(waits: Prisma.AppDeploymentWhereInput) {
        const waiters = await appDeploymentService.claimBuildWaiters(waits);
        await mapConcurrent(waiters, DEPLOYMENT_RECOVERY_CONCURRENCY, async (waiter) => {
            await this.buildAndDeploy(waiter.appId, waiter.forceBuild, waiter.id).catch((error) => {
                console.error(`Deployment ${waiter.id} could not resume after the build it waited for.`, error);
            });
        });
    }

    async reconcileDeploymentsForCompute(
        computeId: string,
        options: { includeBuilding?: boolean; signal?: AbortSignal } = {},
    ) {
        const pending = await appDeploymentService.getPendingForCompute(computeId, options.includeBuilding ?? true);
        // Each App's lock runs its requests one at a time and supersedes all but the latest.
        await mapConcurrent(pending, DEPLOYMENT_RECOVERY_CONCURRENCY, async (request) => {
            if (options.signal?.aborted) return;
            await this.buildAndDeploy(request.appId, request.forceBuild, request.id).catch((error) => {
                console.error(`Deployment ${request.id} recovery failed.`, error);
            });
        });
    }

    async deleteById(id: string) {
        return appDeploymentService.withMutableApp(id, () => this.deleteByIdUnlocked(id));
    }

    private async deleteByIdUnlocked(id: string) {
        const existingApp = await this.getByIdOrUndefined(id);
        if (!existingApp) {
            return;
        }
        const [{ organizationId }, extendedApp] = await Promise.all([
            dataAccess.client.project.findUniqueOrThrow({
                where: { id: existingApp.projectId },
                select: { organizationId: true },
            }),
            this.getExtendedById(id),
        ]);
        const sharedConsumers = await dataAccess.client.appVolume.findMany({
            where: { sharedVolumeId: { in: extendedApp.appVolumes.map((volume) => volume.id) } },
            select: { app: { select: { name: true } } },
        });
        if (sharedConsumers.length > 0) {
            const names = Array.from(new Set(sharedConsumers.map(({ app }) => app.name))).join(", ");
            throw new ServiceException(
                `This App owns storage shared with ${names}. Detach or transfer those shared Volumes before deletion.`,
            );
        }
        return appDeploymentService.cancelPending(id, async () => {
            try {
                const { computeId } = extendedApp.environment;
                // What still runs of it, its tasks and builds, stops first; its Replicas leave their Servers'
                // documents with its rows below.
                await Promise.all([
                    taskService.cancelAllForApp(id),
                    buildService.cancelAllBuildsOfApp(id),
                    registryService.purgeAppImages(computeId, id),
                ]);
                await Promise.all([
                    appLogsService.deleteAllLogsForApp(existingApp.id),
                    deploymentLogService.deleteAllForApp(existingApp.id),
                    appGitSshKeyService.cleanupTempKeyFile(existingApp.id),
                    rm(PathUtils.gitRootPathForApp(existingApp.id), { recursive: true, force: true }),
                    ...extendedApp.appVolumes.flatMap((volume) => [
                        rm(PathUtils.volumeDownloadFolder(volume.id), { recursive: true, force: true }),
                        rm(PathUtils.volumeDownloadZipPath(volume.id), { force: true }),
                    ]),
                ]);
                await this.removeBackups(id);
                await dataAccess.client.app.delete({
                    where: {
                        id,
                    },
                });
                // Certificates no route needs any more go with the certificate reconciler's next pass.
                await signalCompute(computeId);
                const domainIds = new Set(extendedApp.domains.flatMap(({ domainId }) => domainId ?? []));
                await Promise.all([...domainIds].map((domainId) => cloudflareDomainService.sync(domainId)));
            } finally {
                invalidateAppCache(existingApp);
                liveChanges.publish({ topic: "organization", id: organizationId, kind: "apps" });
            }
        });
    }

    /** Its schedules' rows outlive it, detached, so the restores that read their Backups keep their records. */
    private async removeBackups(appId: string) {
        const schedules = { OR: [{ appId }, { volume: { appId } }] };
        await backupPolicyRemovalService.remove(schedules);
        await dataAccess.client.backupPolicy.updateMany({
            where: schedules,
            data: { appId: null, volumeId: null, environmentId: null },
        });
    }

    /** Of one of its Environments when `environmentId` names one. */
    async getAllAppsByProjectID(projectId: string, environmentId?: string): Promise<AppExtendedModel[]> {
        const apps = await dataAccess.client.app.findMany({
            where: { projectId, environmentId },
            ...appViewQuery,
            orderBy: { name: "asc" },
        });
        return apps.map(withReadableHeaders);
    }

    async getNamesByProjectId(projectId: string) {
        return dataAccess.client.app.findMany({
            where: { projectId },
            select: { id: true, name: true, environmentId: true, appType: true, iconSource: true },
            orderBy: { name: "asc" },
        });
    }

    async getAllAppsByProjectIdForOrganization(organizationId: string, projectId: string): Promise<AppExtendedModel[]> {
        const project = await dataAccess.client.project.findFirst({ where: { id: projectId, organizationId } });
        if (!project) return [];
        return this.getAllAppsByProjectID(projectId);
    }

    async getExtendedById(appId: string, tx?: Prisma.TransactionClient): Promise<AppExtendedModel> {
        const client = tx || dataAccess.client;
        return withReadableHeaders(found(await client.app.findFirst({ where: { id: appId }, ...appViewQuery })));
    }

    /**
     * A preview delivers its App's Preview variables, resolved in the Preview Environment. Referenced values are read
     * now, so a retry or rollback delivers the same ones.
     */
    async getExtendedForSnapshot(appId: string, tx?: Prisma.TransactionClient): Promise<AppExecutionModel> {
        const client = tx ?? dataAccess.client;
        const stored = await this.getStoredExtended(appId, tx);
        const shared = await client.environmentVariables.findUnique({
            where: { environmentId: stored.environmentId },
        });
        const context = await this.snapshotContext(stored.environmentId, [stored], shared, tx);
        return this.toSnapshot(stored, context);
    }

    /**
     * What each App would deploy now, and, apart, why an App's snapshot can't be made, such as a reference to a
     * database without a port or password: one such App never hides the others.
     */
    async getSnapshotsForEnvironment(
        environmentId: string,
        appIds: string[],
    ): Promise<{ snapshots: AppExecutionModel[]; problems: Map<string, string> }> {
        const [rows, shared] = await Promise.all([
            dataAccess.client.app.findMany({ where: { id: { in: appIds }, environmentId }, include: appRelations }),
            dataAccess.client.environmentVariables.findUnique({ where: { environmentId } }),
        ]);
        const stored = rows as StoredApp[];
        const context = await this.snapshotContext(environmentId, stored, shared);
        const results = await Promise.allSettled(stored.map((app) => this.toSnapshot(app, context)));
        const snapshots: AppExecutionModel[] = [];
        const problems = new Map<string, string>();
        for (const [index, result] of results.entries()) {
            if (result.status === "fulfilled") snapshots.push(result.value);
            else if (result.reason instanceof ServiceException) problems.set(stored[index].id, result.reason.message);
            else throw result.reason;
        }
        return { snapshots, problems };
    }

    private async snapshotContext(
        environmentId: string,
        stored: StoredApp[],
        shared: { encryptedVariables: string | null } | null,
        tx?: Prisma.TransactionClient,
    ): Promise<SnapshotContext> {
        const sourceIds = [...new Set(stored.flatMap(({ previewSourceAppId }) => previewSourceAppId ?? []))];
        const sources =
            sourceIds.length === 0
                ? []
                : await (tx ?? dataAccess.client).app.findMany({
                      where: { id: { in: sourceIds } },
                      select: { id: true, encryptedPreviewVariables: true },
                  });
        return {
            sharedVariables: EnvVarUtils.decrypt(shared?.encryptedVariables),
            previewVariables: new Map(
                sources.map(({ id, encryptedPreviewVariables }) => [
                    id,
                    EnvVarUtils.decrypt(encryptedPreviewVariables),
                ]),
            ),
            services: serviceVariablesService.directory(environmentId, tx),
        };
    }

    private async toSnapshot(stored: StoredApp, context: SnapshotContext): Promise<AppExecutionModel> {
        const app = this.decryptExtended(stored);
        const sharedVariables = { ...context.sharedVariables };
        if (app.previewSourceAppId) app.variables = { ...context.previewVariables.get(app.previewSourceAppId) };
        const [serviceVariables, serviceEndpoints] = await Promise.all([
            serviceVariablesService.forReferences(context.services, app.variables, sharedVariables),
            serviceVariablesService.endpoints(context.services, app.variables),
        ]);
        app.environment = { ...app.environment, sharedVariables, serviceVariables, serviceEndpoints };
        if (app.sourceType === "GITHUB" || app.gitConnectionId) {
            app.gitUsername = null;
            app.gitToken = null;
        }
        if (app.containerRegistryConnectionId) {
            app.containerRegistryUsername = null;
            app.containerRegistryPassword = null;
        }
        return app;
    }

    async getExtendedForExecution(appId: string, tx?: Prisma.TransactionClient): Promise<AppExecutionModel> {
        const app = await this.getStoredExtended(appId, tx);
        return await this.resolveConnectionCredentials(this.decryptExtended(app));
    }

    private async getStoredExtended(appId: string, tx?: Prisma.TransactionClient): Promise<StoredApp> {
        const app = await (tx || dataAccess.client).app.findFirstOrThrow({
            where: { id: appId },
            include: appRelations,
        });
        return app as StoredApp;
    }

    async getById(appId: string) {
        return await dataAccess.client.app.findFirstOrThrow({ where: { id: appId } });
    }

    async getByIdOrUndefined(appId: string) {
        return await dataAccess.client.app.findFirst({ where: { id: appId } });
    }

    async getByIdOrUndefinedForOrganization(organizationId: string, appId: string) {
        return dataAccess.client.app.findFirst({
            where: { id: appId, project: { organizationId } },
        });
    }

    /** So watch paths can tell them apart. */
    async countPushDeploySiblings(
        organizationId: string,
        app: {
            id: string;
            githubRepositoryOwner?: string | null;
            githubRepositoryName?: string | null;
            gitBranch?: string | null;
        },
    ) {
        if (!app.githubRepositoryOwner || !app.githubRepositoryName || !app.gitBranch) return 0;
        return dataAccess.client.app.count({
            where: {
                id: { not: app.id },
                project: { organizationId },
                sourceType: "GITHUB",
                githubRepositoryOwner: app.githubRepositoryOwner,
                githubRepositoryName: app.githubRepositoryName,
                gitBranch: app.gitBranch,
                autoDeploy: true,
                deployTrigger: "PUSH",
                previewSourceAppId: null,
                deletionStatus: null,
            },
        });
    }

    async getExtendedByIdForOrganization(organizationId: string, appId: string): Promise<AppExtendedModel | null> {
        const app = await dataAccess.client.app.findFirst({
            where: { id: appId, project: { organizationId } },
            ...appViewQuery,
        });
        return app ? withReadableHeaders(app) : null;
    }

    async getByDeployHookId(deployHookId: string) {
        return await dataAccess.client.app.findUnique({ where: { deployHookIdHash: hashDeployHookId(deployHookId) } });
    }

    async save(item: AppWriteInput, createDefaultPort = true, tx?: Prisma.TransactionClient, ownership?: WriteSource) {
        const saved = item.id
            ? await appDeploymentService.withMutableApp(
                  mutationAppId(item.id),
                  () => this.saveUnlocked(item, createDefaultPort, tx, ownership),
                  tx,
              )
            : await this.saveUnlocked(item, createDefaultPort, tx, ownership);
        // A transaction's caller publishes once it commits.
        if (!tx && TRAFFIC_RULE_FIELDS.some((field) => item[field] !== undefined))
            await netConfigService.publishForEnvironment(saved.environmentId);
        return saved;
    }

    private async requireUnchangedEnvironment(
        item: Prisma.AppUncheckedCreateInput | Prisma.AppUncheckedUpdateInput,
        ownedApp: Pick<App, "environmentId" | "projectId">,
        client: Prisma.TransactionClient,
    ) {
        if (!item.environmentId || item.environmentId === ownedApp.environmentId) return;
        const environmentId = item.environmentId as string;
        const ownedEnvironment = await client.environment.findFirst({
            where: { id: environmentId, projectId: ownedApp.projectId },
            select: { id: true },
        });
        if (!ownedEnvironment) throw new ServiceException("Environment not found.");
        throw new ServiceException("Move Apps through the Environment action.");
    }

    /** A second PostgreSQL in an Environment becomes "PostgreSQL 2" instead of failing on the unique name. */
    private async availableName(client: Prisma.TransactionClient, environmentId: string, name: string) {
        const existing = await client.app.findMany({
            where: { environmentId, name: { startsWith: name } },
            select: { name: true },
        });
        const taken = new Set(existing.map((app) => app.name));
        let candidate = name;
        for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${name} ${suffix}`;
        return candidate;
    }

    private async createAppWithDefaultPort(
        item: Prisma.AppUncheckedCreateInput,
        client: Prisma.TransactionClient,
        createDefaultPort: boolean,
    ) {
        const name = await this.availableName(client, item.environmentId, item.name);
        const data = { ...item, name, id: ResourceNameUtils.toAppId(name) };
        await assertUniqueReference(client, item.environmentId, data);
        const app = await client.app.create({ data });
        if (createDefaultPort) await client.appPort.create({ data: { appId: app.id, port: 80 } });
        return app;
    }

    private async validateAppChanges(item: AppWriteInput, client: Prisma.TransactionClient, ownership?: WriteSource) {
        checkedFields(appConfigurationZodModel, item);
        if (item.protection !== undefined && !APP_PROTECTIONS.includes(String(item.protection)))
            throw new ServiceException("protection: Choose NONE, PASSWORD or TEAM.");
        // Allowed addresses are stored in the form the proxy and the firewall read.
        const { allowedAddresses } = checkedFields(trafficSettingsZodModel, item);
        if (allowedAddresses) item.allowedAddresses = allowedAddresses;
        if (item.id && ownership?.source !== "stack")
            await appSourceOwnershipService.assertEditable(client, mutationAppId(item.id), item);
    }

    private async saveUnlocked(
        item: AppWriteInput,
        createDefaultPort = true,
        tx?: Prisma.TransactionClient,
        ownership?: WriteSource,
    ) {
        const client = tx || dataAccess.client;
        await this.validateAppChanges(item, client, ownership);
        let saved: SavedApp | undefined;
        try {
            saved = item.id
                ? await this.updateOwnedApp(item, client)
                : await this.createApp(item as AppCreateInput, client, createDefaultPort);
            item.id = saved.app.id;
            return saved.app;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
                throw new ServiceException(
                    typeof item.name === "string"
                        ? `An App named ${item.name} already exists in this Environment.`
                        : "An App with this name already exists in this Environment.",
                );
            throw error;
        } finally {
            if (saved) {
                liveChanges.publish({ topic: "app", id: saved.app.id, projectId: saved.projectId });
                liveChanges.publish({ topic: "organization", id: saved.organizationId, kind: "apps" });
            }
        }
    }

    private async updateOwnedApp(item: AppWriteInput, client: Prisma.TransactionClient): Promise<SavedApp> {
        const ownedApp = await client.app.findFirst({
            where: { id: item.id as string },
            select: {
                ...appSettingsSelect,
                id: true,
                projectId: true,
                environmentId: true,
                gitUrl: true,
                gitToken: true,
                containerImageSource: true,
                containerRegistryPassword: true,
                dockerBuildArgs: true,
                healthCheckHttpHeadersJson: true,
                vaultSelection: true,
                vaultKeys: true,
                appVolumes: { select: { sharedAccess: true } },
                project: { select: { organizationId: true } },
            },
        });
        if (!ownedApp) throw new ServiceException("App not found.");
        if (item.projectId && item.projectId !== ownedApp.projectId) throw new ServiceException("App not found.");
        await this.requireUnchangedEnvironment(item, ownedApp, client);
        if (typeof item.name === "string")
            await assertUniqueReference(client, ownedApp.environmentId, { id: ownedApp.id, name: item.name });
        const { dockerBuildArgs: storedBuildArgs, vaultSelection, vaultKeys, ...stored } = ownedApp;
        assertAppSettings({
            ...stored,
            ...settingsOf(item),
            dockerBuildArgs: item.dockerBuildArgs === storedBuildArgs ? undefined : settingsOf(item).dockerBuildArgs,
        });
        const app = await client.app.update({
            where: { id: item.id as string },
            data: {
                ...this.encryptAppSecrets(item, ownedApp),
                ...(vaultSelectionChanged(item, { vaultSelection, vaultKeys }) ? STALE_VAULT_DIGEST : {}),
            },
        });
        return { app, projectId: ownedApp.projectId, organizationId: ownedApp.project.organizationId };
    }

    private async createApp(
        item: AppCreateInput,
        client: Prisma.TransactionClient,
        createDefaultPort: boolean,
    ): Promise<SavedApp> {
        const { projectId, environmentId } = item;
        if (!projectId || !environmentId) throw new ServiceException("Project and Environment are required.");
        const environment = await client.environment.findFirst({
            where: { id: environmentId, projectId },
            select: { id: true, organizationId: true },
        });
        if (!environment) throw new ServiceException("Environment does not belong to this Project.");
        assertAppSettings(settingsOf(item));
        const app = await this.createAppWithDefaultPort(
            this.encryptAppSecrets(item) as Prisma.AppUncheckedCreateInput,
            client,
            createDefaultPort,
        );
        return { app, projectId, organizationId: environment.organizationId };
    }

    /** Variables change only when `app.variables` is given. */
    async saveAppExtendedModel(app: AppExtendedSaveModel, tx?: Prisma.TransactionClient) {
        if (!app.id) return this.saveAppExtendedModelUnlocked(app, tx);
        const owners = await this.getSharedVolumeOwners(
            app.appVolumes.flatMap((volume) => (volume.sharedVolumeId ? [volume.sharedVolumeId] : [])),
            tx,
        );
        return appDeploymentService.withMutableApps(
            [app.id, ...owners],
            () => this.saveAppExtendedModelUnlocked(app, tx),
            tx,
        );
    }

    /** One after another: `save` usually writes through one transaction. */
    async saveAppChildren<T>(items: T[], appId: string, save: (item: T & { appId: string }) => Promise<unknown>) {
        for (const item of items) {
            // The interactive transaction is a single connection that cannot run queries side by side.
            await save({ ...item, appId });
        }
    }

    private async saveAppExtendedModelUnlocked(app: AppExtendedSaveModel, tx?: Prisma.TransactionClient) {
        const parsedAppModel = AppModel.merge(subItemWriteMeta).parse(app);
        const savedApp = await this.save(
            {
                ...parsedAppModel,
                id: app.id,
                variables: app.variables,
            },
            false,
            tx,
        );

        const savedAppId = savedApp.id;

        await this.saveAppChildren(appVolumeWriteZodModel.array().parse(app.appVolumes), savedAppId, (volume) =>
            this.saveVolume(volume, tx),
        );
        await this.saveAppChildren(
            AppFileMountModel.merge(subItemWriteMeta).array().parse(app.appFileMounts),
            savedAppId,
            (fileMount) => this.saveFileMount(fileMount, tx),
        );
        await this.saveAppChildren(
            AppPortModel.merge(subItemWriteMeta).array().parse(app.appPorts),
            savedAppId,
            (port) => this.savePort(port, tx),
        );
        await this.saveAppChildren(
            AppPublicPortModel.merge(subItemWriteMeta).array().parse(app.publicPorts),
            savedAppId,
            (exposure) => this.savePublicPort(exposure, tx),
        );
        await this.saveAppChildren(
            AppBasicAuthModel.merge(subItemWriteMeta).array().parse(app.appBasicAuths),
            savedAppId,
            (basicAuth) => this.saveBasicAuth(basicAuth, tx),
        );

        return await this.getExtendedById(savedAppId, tx);
    }

    /**
     * Whoever has the URL can deploy the App, so only its hash is stored and the ID is returned only when it is made.
     */
    async issueDeployHookId(
        appId: string,
        rotate = false,
    ): Promise<{ created: true; deployHookId: string } | { created: false }> {
        const { deployHookIdHash } = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: { deployHookIdHash: true },
        });
        if (deployHookIdHash && !rotate) return { created: false };
        const deployHookId = crypto.randomBytes(32).toString("hex");
        try {
            await dataAccess.client.app.update({
                where: { id: appId },
                data: { deployHookIdHash: hashDeployHookId(deployHookId) },
            });
        } finally {
            liveChanges.publish({ topic: "app", id: appId });
        }
        return { created: true, deployHookId };
    }

    async getAllVolumesWithApp() {
        return await dataAccess.client.appVolume.findMany({
            include: {
                app: true,
            },
            orderBy: {
                appId: "asc",
            },
        });
    }

    async getVolumeById(id: string) {
        return await dataAccess.client.appVolume.findFirst({
            where: {
                id,
            },
        });
    }

    /** A claim never reaches another namespace. */
    async getShareableVolumesByEnvironmentId(environmentId: string, appId: string) {
        return await dataAccess.client.appVolume.findMany({
            where: {
                app: {
                    environmentId,
                },
                appId: {
                    not: appId,
                },
                shareWithOtherApps: true,
                sharedAccess: true,
                sharedVolumeId: null,
            },
            include: {
                app: { select: { name: true } },
            },
            orderBy: {
                createdAt: "desc",
            },
        });
    }

    async saveVolume(
        volumeToBeSaved: Prisma.AppVolumeUncheckedCreateInput | Prisma.AppVolumeUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
        source?: WriteSource,
    ) {
        const appId = mutationAppId(volumeToBeSaved.appId);
        await appSourceOwnershipService.assertUnmanaged(tx ?? dataAccess.client, appId, ["appVolumes"], source);
        let sharedId = volumeToBeSaved.sharedVolumeId;
        if (sharedId === undefined && typeof volumeToBeSaved.id === "string") {
            sharedId = (
                await (tx ?? dataAccess.client).appVolume.findFirst({
                    where: { id: volumeToBeSaved.id, appId },
                    select: { sharedVolumeId: true },
                })
            )?.sharedVolumeId;
        }
        if (sharedId !== undefined && sharedId !== null && typeof sharedId !== "string")
            throw new ServiceException("Shared Volume must use an explicit ID.");
        const owners = await this.getSharedVolumeOwners(sharedId ? [sharedId] : [], tx);
        const saved = await appDeploymentService.withMutableApps(
            [appId, ...owners],
            () => this.saveVolumeUnlocked(volumeToBeSaved, tx),
            tx,
        );
        // Within a transaction the App is being made, and its Volumes have no image yet.
        if (!tx) await volumeService.applySizes(appId);
        return saved;
    }

    private async getSharedVolumeOwners(ids: string[], tx?: Prisma.TransactionClient): Promise<string[]> {
        if (ids.length === 0) return [];
        const volumes = await (tx ?? dataAccess.client).appVolume.findMany({
            where: { id: { in: ids } },
            select: { id: true, appId: true },
        });
        if (new Set(volumes.map((volume) => volume.id)).size !== new Set(ids).size)
            throw new ServiceException("Shared Volume not found.");
        return volumes.map((volume) => volume.appId);
    }

    private async saveVolumeUnlocked(
        volumeToBeSaved: Prisma.AppVolumeUncheckedCreateInput | Prisma.AppVolumeUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
    ) {
        let savedItem: AppVolume;
        const client = tx || dataAccess.client;
        const existingApp = await readChildOwner(client, volumeToBeSaved.appId);
        const existingAppWithSameVolumeMountPath = await client.appVolume.findMany({
            where: {
                appId: volumeToBeSaved.appId as string,
            },
        });
        const previousVolume = existingAppWithSameVolumeMountPath.find((volume) => volume.id === volumeToBeSaved.id);
        if (volumeToBeSaved.id && !previousVolume) throw new ServiceException("Volume not found.");
        await appSourceOwnershipService.assertVolumeEditable(client, volumeToBeSaved);
        const sharedId =
            volumeToBeSaved.sharedVolumeId === undefined
                ? previousVolume?.sharedVolumeId
                : volumeToBeSaved.sharedVolumeId;
        if (sharedId) {
            if (typeof sharedId !== "string") throw new ServiceException("Shared Volume must use an explicit ID.");
            const source = await client.appVolume.findUniqueOrThrow({
                where: { id: sharedId },
                include: { app: true },
            });
            assertSharedVolume(source, existingApp);
        } else {
            volumeToBeSaved = {
                ...volumeToBeSaved,
                // Written with plain values, never update operations.
                sharedAccess: assertVolumeSettings(
                    volumeToBeSaved as Parameters<typeof assertVolumeSettings>[0],
                    previousVolume,
                    existingApp,
                ),
            };
        }
        await volumeService.assertRoom(
            client,
            existingApp.id,
            { ...volumeToBeSaved, sharedVolumeId: sharedId },
            previousVolume,
        );

        if (
            existingAppWithSameVolumeMountPath
                .filter((x) => x.id !== volumeToBeSaved.id)
                .some((x) => x.containerMountPath === volumeToBeSaved.containerMountPath)
        ) {
            throw new ServiceException(
                `This App already has a Volume at ${String(volumeToBeSaved.containerMountPath)}. Choose another mount path.`,
            );
        }

        try {
            if (volumeToBeSaved.id) {
                savedItem = await client.appVolume.update({
                    where: {
                        id: volumeToBeSaved.id as string,
                    },
                    data: volumeToBeSaved,
                });
            } else {
                savedItem = await client.appVolume.create({
                    data: volumeToBeSaved as Prisma.AppVolumeUncheckedCreateInput,
                });
            }
        } finally {
            invalidateAppCache(existingApp);
        }
        return savedItem;
    }

    async deleteVolumeById(id: string) {
        const record = await dataAccess.client.appVolume.findFirst({ where: { id }, select: { appId: true } });
        if (!record) return;
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, record.appId, ["appVolumes"]);
        return appDeploymentService.withMutableApp(record.appId, () => this.deleteVolumeByIdUnlocked(id));
    }

    private async deleteVolumeByIdUnlocked(id: string) {
        const existingVolume = await dataAccess.client.appVolume.findFirst({
            where: {
                id,
            },
            include: {
                app: true,
                sharedVolumes: true,
            },
        });
        if (!existingVolume) {
            return;
        }

        if (existingVolume.sharedVolumes.length > 0)
            throw new ServiceException("Detach shared Volume consumers before deleting this Volume.");
        try {
            await this.removeVolumeBackups(id);
            await dataAccess.client.appVolume.delete({
                where: {
                    id,
                },
            });
            // Its image goes from its Server once no Replica mounts it (VolumeDeletion, written by the database).
            if (existingVolume.serverId) signalNodeWork(existingVolume.serverId);
        } finally {
            invalidateAppCache(existingVolume.app);
        }
    }

    /** As `removeBackups` does for a whole App. */
    private async removeVolumeBackups(volumeId: string) {
        await backupPolicyRemovalService.remove({ volumeId });
        await dataAccess.client.backupPolicy.updateMany({ where: { volumeId }, data: { volumeId: null } });
    }

    async saveFileMount(
        fileMountToBeSaved: Prisma.AppFileMountUncheckedCreateInput | Prisma.AppFileMountUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
    ) {
        return appDeploymentService.withMutableApp(
            mutationAppId(fileMountToBeSaved.appId),
            () => this.saveFileMountUnlocked(fileMountToBeSaved, tx),
            tx,
        );
    }

    private async saveFileMountUnlocked(
        fileMountToBeSaved: Prisma.AppFileMountUncheckedCreateInput | Prisma.AppFileMountUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
    ) {
        let savedItem: AppFileMount;
        const client = tx || dataAccess.client;
        const existingApp = await readChildOwner(client, fileMountToBeSaved.appId);
        const existingAppWithSameVolumeMountPath = await client.appFileMount.findMany({
            where: {
                appId: fileMountToBeSaved.appId as string,
            },
        });
        if (fileMountToBeSaved.id && !existingAppWithSameVolumeMountPath.some(({ id }) => id === fileMountToBeSaved.id))
            throw new ServiceException("File mount not found.");

        if (
            existingAppWithSameVolumeMountPath
                .filter((x) => x.id !== fileMountToBeSaved.id)
                .some((x) => x.containerMountPath === fileMountToBeSaved.containerMountPath)
        ) {
            throw new ServiceException(
                `This App already mounts a file at ${String(fileMountToBeSaved.containerMountPath)}. Choose another mount path.`,
            );
        }

        const data =
            typeof fileMountToBeSaved.content === "string"
                ? { ...fileMountToBeSaved, content: CryptoUtils.encrypt(fileMountToBeSaved.content) }
                : fileMountToBeSaved;
        try {
            if (fileMountToBeSaved.id) {
                savedItem = await client.appFileMount.update({
                    where: {
                        id: fileMountToBeSaved.id as string,
                    },
                    data,
                });
            } else {
                savedItem = await client.appFileMount.create({
                    data: data as Prisma.AppFileMountUncheckedCreateInput,
                });
            }
        } finally {
            invalidateAppCache(existingApp);
        }
        return { ...savedItem, content: CryptoUtils.decrypt(savedItem.content) };
    }

    async getFileMountsWithContent(appId: string): Promise<AppFileMount[]> {
        return decryptFileMounts(await dataAccess.client.appFileMount.findMany({ where: { appId } }));
    }

    async deleteFileMountById(id: string) {
        const record = await dataAccess.client.appFileMount.findFirst({ where: { id }, select: { appId: true } });
        if (!record) return;
        return appDeploymentService.withMutableApp(record.appId, () => this.deleteFileMountByIdUnlocked(id));
    }

    private async deleteFileMountByIdUnlocked(id: string) {
        const existingVolume = await dataAccess.client.appFileMount.findFirst({
            where: {
                id,
            },
            include: {
                app: true,
            },
        });
        if (!existingVolume) {
            return;
        }
        try {
            await dataAccess.client.appFileMount.delete({
                where: {
                    id,
                },
            });
        } finally {
            invalidateAppCache(existingVolume.app);
        }
    }

    async savePort(
        portToBeSaved: Prisma.AppPortUncheckedCreateInput | Prisma.AppPortUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
        source?: WriteSource,
    ) {
        const appId = mutationAppId(portToBeSaved.appId);
        await appSourceOwnershipService.assertUnmanaged(tx ?? dataAccess.client, appId, ["appPorts"], source);
        return appDeploymentService.withMutableApp(appId, () => this.savePortUnlocked(portToBeSaved, tx), tx);
    }

    private async savePortUnlocked(
        portToBeSaved: Prisma.AppPortUncheckedCreateInput | Prisma.AppPortUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
    ) {
        let savedItem: AppPort;
        const client = tx || dataAccess.client;
        const existingApp = await readChildOwner(client, portToBeSaved.appId);
        const allPortsOfApp = await client.appPort.findMany({
            where: {
                appId: portToBeSaved.appId as string,
            },
        });
        if (portToBeSaved.id && !allPortsOfApp.some(({ id }) => id === portToBeSaved.id))
            throw new ServiceException("Port not found.");
        const protocolUpdate = portToBeSaved.protocol;
        const protocol =
            typeof protocolUpdate === "string"
                ? protocolUpdate
                : (protocolUpdate?.set ??
                  allPortsOfApp.find((port) => port.id === portToBeSaved.id)?.protocol ??
                  "TCP");
        if (
            allPortsOfApp
                .filter((x) => x.id !== portToBeSaved.id)
                .some((x) => x.port === portToBeSaved.port && x.protocol === protocol)
        ) {
            throw new ServiceException("Port is already configured within the same app.");
        }
        try {
            if (portToBeSaved.id) {
                const previous = allPortsOfApp.find(({ id }) => id === portToBeSaved.id);
                savedItem = await client.appPort.update({
                    where: {
                        id: portToBeSaved.id as string,
                    },
                    data: portToBeSaved,
                });
                if (previous && previous.port !== savedItem.port)
                    await this.movePortUsers(client, savedItem.appId, previous.port, savedItem.port);
            } else {
                savedItem = await client.appPort.create({
                    data: portToBeSaved as Prisma.AppPortUncheckedCreateInput,
                });
            }
        } finally {
            invalidateAppCache(existingApp);
        }
        return savedItem;
    }

    /**
     * A Health Check left on the old port would pass on an App that still listens there, hiding that nothing answers on
     * the new one.
     */
    private async movePortUsers(client: Prisma.TransactionClient, appId: string, from: number, to: number) {
        await client.appDomain.updateMany({ where: { appId, port: from }, data: { port: to } });
        await client.app.updateMany({
            where: { id: appId, healthCheckHttpPort: from },
            data: { healthCheckHttpPort: to },
        });
        await client.app.updateMany({
            where: { id: appId, healthCheckTcpPort: from },
            data: { healthCheckTcpPort: to },
        });
    }

    async getPortById(portId: string) {
        return await dataAccess.client.appPort.findFirstOrThrow({
            where: {
                id: portId,
            },
        });
    }

    async deletePortById(id: string, source?: WriteSource) {
        const record = await dataAccess.client.appPort.findFirst({ where: { id }, select: { appId: true } });
        if (!record) return;
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, record.appId, ["appPorts"], source);
        return appDeploymentService.withMutableApp(record.appId, () => this.deletePortByIdUnlocked(id));
    }

    private async deletePortByIdUnlocked(id: string) {
        const existingPort = await dataAccess.client.appPort.findFirst({
            where: {
                id,
            },
            include: {
                app: true,
            },
        });
        if (!existingPort) {
            return;
        }
        const domains = await dataAccess.client.appDomain.count({
            where: { appId: existingPort.appId, port: existingPort.port },
        });
        if (domains > 0) {
            throw new ServiceException(`Port ${existingPort.port} still serves domains. Remove or edit them first.`);
        }
        try {
            await dataAccess.client.appPort.delete({
                where: {
                    id,
                },
            });
        } finally {
            liveChanges.publish({ topic: "app", id: existingPort.appId, projectId: existingPort.app.projectId });
        }
    }

    async getAccess(appId: string): Promise<AccessSettings> {
        return dataAccess.client.app.findUniqueOrThrow({ where: { id: appId }, select: accessSelect });
    }

    /** Call it after the save succeeded. */
    async recordAccessChanges(appId: string, before: AccessSettings, actor: SecurityActor, source?: "fastploy.yaml") {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: { name: true, ...accessSelect, environment: { select: { computeId: true } } },
        });
        for (const change of accessChanges(app.name, before, app)) {
            // Entries of one save keep the order of its settings in the history, which sorts by time.
            await securityActivityService.record({
                computeId: app.environment.computeId,
                appId,
                actor,
                action: change.action,
                summary: source ? `${change.summary}, from ${source}` : change.summary,
                details: { ...change.details, ...(source && { source }) },
            });
        }
    }

    /** When the Compute does not answer, the save still stands: Servers fetch their documents at their next poll. */
    async applyAccess(appId: string) {
        try {
            const app = await this.getExtendedForExecution(appId);
            await signalCompute(app.environment.computeId);
            if (app.publicDomain) await publicDatabaseService.apply(app);
        } catch (error) {
            console.warn("[Access] Applying deferred", appId, error instanceof Error ? error.message : error);
        }
    }

    async saveBasicAuth(
        itemToBeSaved: Prisma.AppBasicAuthUncheckedCreateInput | Prisma.AppBasicAuthUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
    ) {
        return appDeploymentService.withMutableApp(
            mutationAppId(itemToBeSaved.appId),
            () => this.saveBasicAuthUnlocked(itemToBeSaved, tx),
            tx,
        );
    }

    private async saveBasicAuthUnlocked(
        itemToBeSaved: Prisma.AppBasicAuthUncheckedCreateInput | Prisma.AppBasicAuthUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
    ) {
        let savedItem: AppBasicAuth;
        const client = tx || dataAccess.client;
        const existingApp = await readChildOwner(client, itemToBeSaved.appId);
        await appSourceOwnershipService.assertProtectionEditable(client, existingApp.id);
        await assertLoginWritable(client, existingApp.id, itemToBeSaved);
        const encryptedItem = {
            ...itemToBeSaved,
            ...(typeof itemToBeSaved.password === "string" && itemToBeSaved.password
                ? { password: CryptoUtils.encrypt(itemToBeSaved.password) }
                : {}),
        };
        if (itemToBeSaved.id && !itemToBeSaved.password) delete encryptedItem.password;
        try {
            if (itemToBeSaved.id) {
                savedItem = await client.appBasicAuth.update({
                    where: {
                        id: itemToBeSaved.id as string,
                    },
                    data: encryptedItem,
                });
            } else {
                savedItem = await client.appBasicAuth.create({
                    data: encryptedItem as Prisma.AppBasicAuthUncheckedCreateInput,
                });
            }
        } finally {
            invalidateAppCache(existingApp);
        }
        return { ...savedItem, password: "" };
    }

    async deleteBasicAuthById(id: string) {
        const record = await dataAccess.client.appBasicAuth.findFirst({ where: { id }, select: { appId: true } });
        if (!record) return;
        return appDeploymentService.withMutableApp(record.appId, () => this.deleteBasicAuthByIdUnlocked(id));
    }

    private async deleteBasicAuthByIdUnlocked(id: string) {
        const existingItem = await dataAccess.client.appBasicAuth.findFirst({
            where: {
                id,
            },
            include: {
                app: true,
            },
        });
        if (!existingItem) {
            return;
        }
        await appSourceOwnershipService.assertProtectionEditable(dataAccess.client, existingItem.appId);
        try {
            await dataAccess.client.appBasicAuth.delete({
                where: {
                    id,
                },
            });
        } finally {
            liveChanges.publish({ topic: "app", id: existingItem.appId, projectId: existingItem.app.projectId });
        }
    }

    /** Until a Deployment reads `passwordVariable`, the password is empty and nobody gets through. */
    async setFileBasicAuth(appId: string, username: string, passwordVariable: string) {
        await appDeploymentService.withMutableApp(appId, async () => {
            const app = await dataAccess.client.app.findUniqueOrThrow({
                where: { id: appId },
                select: { id: true, projectId: true },
            });
            try {
                await dataAccess.client.$transaction(async (tx) => {
                    await tx.appBasicAuth.deleteMany({ where: { appId } });
                    await tx.appBasicAuth.create({ data: { appId, username, passwordVariable, password: "" } });
                });
            } finally {
                invalidateAppCache(app);
            }
        });
    }

    async getBasicAuthById(id: string) {
        const item = await dataAccess.client.appBasicAuth.findFirstOrThrow({
            where: {
                id,
            },
        });
        return { ...item, password: "" };
    }

    async getAllForOrganization(organizationId: string): Promise<AppExtendedModel[]> {
        const apps = await dataAccess.client.app.findMany({
            where: { project: { organizationId } },
            orderBy: [{ project: { name: "asc" } }, { name: "asc" }],
            ...appViewQuery,
        });
        return apps.map(withReadableHeaders);
    }

    /**
     * Stored ciphertext in the input is dropped: callers spread whole App rows into saves, and a stale row would write
     * old variables back.
     */
    private encryptAppSecrets(
        { variables, encryptedVariables: _stored, encryptedPreviewVariables: _storedPreview, ...item }: AppWriteInput,
        existing?: Pick<
            App,
            | "gitUrl"
            | "gitToken"
            | "containerImageSource"
            | "containerRegistryPassword"
            | "dockerBuildArgs"
            | "healthCheckHttpHeadersJson"
        >,
    ) {
        const encrypted = {
            ...item,
            healthCheckHttpHeadersJson: headersToWrite(item.healthCheckHttpHeadersJson, existing),
        };
        for (const field of ["gitToken", "containerRegistryPassword", "dockerBuildArgs"] as const) {
            const value = encrypted[field];
            if (existing && value === existing[field]) delete encrypted[field];
            else if (typeof value === "string" && value) encrypted[field] = CryptoUtils.encrypt(value);
            else if (item.id) delete encrypted[field];
        }
        if (existing) Object.assign(encrypted, credentialsLeftBehind(existing, item as Partial<App>));
        return variables ? { ...encrypted, encryptedVariables: EnvVarUtils.encrypt(variables) } : encrypted;
    }

    private decryptExtended({
        encryptedVariables,
        encryptedPreviewVariables: _previewVariables,
        ...app
    }: StoredApp): AppExecutionModel {
        const decrypted = {
            ...app,
            appFileMounts: decryptFileMounts(app.appFileMounts),
            variables: EnvVarUtils.decrypt(encryptedVariables),
            appBasicAuths: app.appBasicAuths.map((item) => ({ ...item })),
            healthCheckHttpHeadersJson: decryptHeaders(app.healthCheckHttpHeadersJson),
        };
        for (const field of ["gitToken", "containerRegistryPassword", "dockerBuildArgs"] as const) {
            const value = decrypted[field];
            if (value?.startsWith(`${CryptoUtils.VERSION}:`)) decrypted[field] = CryptoUtils.decrypt(value);
        }
        for (const item of decrypted.appBasicAuths) {
            if (item.password.startsWith(`${CryptoUtils.VERSION}:`)) item.password = CryptoUtils.decrypt(item.password);
        }
        return decrypted;
    }

    async resolveConnectionCredentials<T extends AppExecutionModel>(snapshot: T): Promise<T> {
        const app = await withGitSourceCredentials(snapshot.project.organizationId, snapshot);
        if (app.sourceType === "CONTAINER") {
            const pull = await containerRegistryConnectionService.pullCredentials(app.project.organizationId, app);
            app.containerRegistryUsername = pull?.username ?? null;
            app.containerRegistryPassword = pull?.password ?? null;
        }
        return app;
    }

    async savePublicPort(
        appPublicPort: Prisma.AppPublicPortUncheckedCreateInput | Prisma.AppPublicPortUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
        source?: WriteSource,
    ) {
        const appId = mutationAppId(appPublicPort.appId);
        await appSourceOwnershipService.assertUnmanaged(tx ?? dataAccess.client, appId, ["publicPorts"], source);
        const saved = await appDeploymentService.withMutableApp(
            appId,
            () => this.savePublicPortUnlocked(appPublicPort, tx),
            tx,
        );
        // A public port applies without a deploy: net.config carries it to the entrances, the security state opens it.
        if (!tx) {
            await netConfigService.publish(saved.computeId);
            await signalCompute(saved.computeId);
        }
        return saved;
    }

    private async savePublicPortUnlocked(
        appPublicPort: Prisma.AppPublicPortUncheckedCreateInput | Prisma.AppPublicPortUncheckedUpdateInput,
        tx?: Prisma.TransactionClient,
    ) {
        const client = tx || dataAccess.client;
        const existingApp = await readChildOwner(client, appPublicPort.appId);
        const computeId = existingApp.environment.computeId;
        const saving = { appId: existingApp.id, ...(await exposureValues(client, computeId, appPublicPort)) };
        const held = await client.appPublicPort.findMany({
            where: { computeId, publicPort: saving.port, NOT: { id: appPublicPort.id as string | undefined } },
            select: { appId: true, protocol: true },
        });
        const conflict = publicPortConflict(saving, held);
        if (conflict) throw new ServiceException(conflict);
        if (appPublicPort.keepClientAddress === true)
            await placementService.assertKeptAddressPlaceable(client, existingApp.id, computeId);

        const data = { ...appPublicPort, publicPort: saving.port, computeId };
        try {
            return appPublicPort.id
                ? await client.appPublicPort.update({ where: { id: appPublicPort.id as string }, data })
                : await client.appPublicPort.create({ data: data as Prisma.AppPublicPortUncheckedCreateInput });
        } finally {
            invalidateAppCache(existingApp);
        }
    }

    async getPublicPortById(id: string) {
        return await dataAccess.client.appPublicPort.findFirstOrThrow({
            where: { id },
        });
    }

    async deletePublicPortById(id: string, source?: WriteSource) {
        const record = await dataAccess.client.appPublicPort.findFirst({ where: { id }, select: { appId: true } });
        if (!record) return;
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, record.appId, ["publicPorts"], source);
        return appDeploymentService.withMutableApp(record.appId, () => this.deletePublicPortByIdUnlocked(id));
    }

    private async deletePublicPortByIdUnlocked(id: string) {
        const existing = await dataAccess.client.appPublicPort.findFirst({
            where: { id },
            include: { app: true },
        });
        if (!existing) {
            return;
        }
        try {
            await dataAccess.client.appPublicPort.delete({
                where: { id },
            });
            await netConfigService.publish(existing.computeId);
        } finally {
            liveChanges.publish({ topic: "app", id: existing.appId, projectId: existing.app.projectId });
        }
    }
}

/**
 * Read alone, not with every relation `getExtendedById` loads, since a template or a fastploy.yaml apply writes many of
 * them in a row.
 */
function readChildOwner(client: Prisma.TransactionClient, appId: unknown) {
    return client.app.findFirstOrThrow({
        where: { id: appId as string },
        select: {
            id: true,
            projectId: true,
            environmentId: true,
            replicas: true,
            autoscalingEnabled: true,
            autoscalingMaxReplicas: true,
            environment: { select: { computeId: true } },
        },
    });
}

async function exposureValues(
    client: Prisma.TransactionClient,
    computeId: string,
    exposure: Prisma.AppPublicPortUncheckedCreateInput | Prisma.AppPublicPortUncheckedUpdateInput,
) {
    const stored = exposure.id
        ? await client.appPublicPort.findFirst({
              where: { id: exposure.id as string, appId: exposure.appId as string },
              select: { publicPort: true, protocol: true },
          })
        : { publicPort: undefined, protocol: "TCP" };
    if (!stored) throw new ServiceException("TCP/UDP port not found.");
    const protocol = (exposure.protocol as string | undefined) ?? stored.protocol;
    const port =
        (exposure.publicPort as number | undefined) ?? stored.publicPort ?? (await freePublicPort(client, computeId));
    return { port, protocol };
}

async function freePublicPort(client: Prisma.TransactionClient, computeId: string): Promise<number> {
    const taken = await client.appPublicPort.findMany({ where: { computeId }, select: { publicPort: true } });
    const port = assignPublicPort(taken.map(({ publicPort }) => publicPort));
    if (port === undefined)
        throw new ServiceException("Every public port of this Compute is in use. Remove one first.");
    return port;
}

const appRelations = {
    project: true,
    environment: { include: { compute: true } },
    // Whether a hostname may use Cloudflare's proxy depends on its Domain's zone.
    domains: { include: { domain: { select: { name: true, cloudflareZoneId: true, cloudflareZoneName: true } } } },
    appVolumes: true,
    appPorts: true,
    publicPorts: true,
    appFileMounts: true,
    appBasicAuths: true,
} satisfies Prisma.AppInclude;

/**
 * Secret and ciphertext columns are not loaded at all, so they cannot reach a browser or API client. Only Deployments
 * and builds read them, through `getStoredExtended`.
 */
const appViewQuery = {
    omit: {
        encryptedVariables: true,
        encryptedPreviewVariables: true,
        gitToken: true,
        containerRegistryPassword: true,
        dockerBuildArgs: true,
        deployHookIdHash: true,
        vaultDigest: true,
        vaultDigestVersion: true,
    },
    include: {
        ...appRelations,
        appFileMounts: { omit: { content: true } },
        appBasicAuths: { omit: { password: true } },
    },
} satisfies Pick<Prisma.AppFindManyArgs, "omit" | "include">;

type StoredApp = Omit<AppExecutionModel, "variables" | "environment"> & {
    environment: AppExtendedModel["environment"];
    encryptedVariables: string | null;
    encryptedPreviewVariables: string | null;
};

type SnapshotContext = {
    sharedVariables: EnvVariables;
    previewVariables: Map<string, EnvVariables>;
    services: ServiceDirectory;
};

function checkedFields<T extends z.ZodObject>(model: T, item: AppWriteInput): z.output<T> {
    const fields = Object.fromEntries(Object.entries(item).filter(([key]) => Object.hasOwn(model.shape, key)));
    const validated = model.safeParse(fields);
    if (!validated.success)
        throw new ServiceException(
            validated.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(" "),
        );
    return validated.data;
}

type AppWriteInput = (Prisma.AppUncheckedCreateInput | Prisma.AppUncheckedUpdateInput) & { variables?: EnvVariables };

const appSettingsSelect = {
    appType: true,
    sourceType: true,
    buildMethod: true,
    replicas: true,
    autoscalingEnabled: true,
    autoscalingMinReplicas: true,
    autoscalingMaxReplicas: true,
    cpuReservation: true,
    entrypoint: true,
    startCommand: true,
    dockerfilePath: true,
    rootDirectory: true,
    dockerBuildContext: true,
    dockerBuildTarget: true,
    watchPaths: true,
} satisfies Prisma.AppSelect;

/** Writes set plain values, never operations. */
function settingsOf(item: AppWriteInput): AppSettings {
    const values = item as Record<string, unknown>;
    return Object.fromEntries(
        [...Object.keys(appSettingsSelect), "dockerBuildArgs"]
            .filter((key) => values[key] !== undefined)
            .map((key) => [key, values[key]]),
    ) as AppSettings;
}
type AppCreateInput = Prisma.AppUncheckedCreateInput & { variables?: EnvVariables };

const STALE_VAULT_DIGEST = { vaultDigest: null, vaultDigestVersion: null } satisfies Prisma.AppUncheckedUpdateInput;

/**
 * Its stored hash is of the old selection and still marks the current Vault version, so polling would never replace it.
 */
function vaultSelectionChanged(item: AppWriteInput, stored: Pick<App, "vaultSelection" | "vaultKeys">) {
    const selection = item.vaultSelection ?? stored.vaultSelection;
    const keys = (item.vaultKeys as string[] | undefined) ?? stored.vaultKeys;
    return selection !== stored.vaultSelection || JSON.stringify(keys) !== JSON.stringify(stored.vaultKeys);
}

/** Health check headers often carry a token, so they are stored encrypted. */
function headersToWrite(
    value: AppWriteInput["healthCheckHttpHeadersJson"],
    existing?: Pick<App, "healthCheckHttpHeadersJson">,
) {
    if (typeof value !== "string" || value === existing?.healthCheckHttpHeadersJson) return value;
    return value ? CryptoUtils.encrypt(value) : null;
}

function decryptHeaders<T extends string | null | undefined>(stored: T): T {
    return (stored ? CryptoUtils.decrypt(stored) : stored) as T;
}

/** An App can be deleted after a request checked that it exists; the answer is the same as for one that never did. */
function found<T>(app: T | null): T {
    if (!app) throw new ApiNotFoundException();
    return app;
}

/** `appForViewer` hides their values from readers. */
function withReadableHeaders<T extends { healthCheckHttpHeadersJson: string | null }>(app: T): T {
    return { ...app, healthCheckHttpHeadersJson: decryptHeaders(app.healthCheckHttpHeadersJson) };
}

function decryptFileMounts(fileMounts: AppFileMount[]): AppFileMount[] {
    return fileMounts.map((mount) => ({ ...mount, content: CryptoUtils.decrypt(mount.content) }));
}

function mutationAppId(value: unknown): string {
    if (typeof value !== "string" || !value) throw new ServiceException("An explicit App ID is required.");
    return value;
}

/** The proxy would keep only the last of two logins sharing a username. */
async function assertLoginWritable(
    client: Prisma.TransactionClient,
    appId: string,
    { id, username }: Prisma.AppBasicAuthUncheckedUpdateInput,
) {
    if (id && !(await client.appBasicAuth.findFirst({ where: { id: id as string, appId }, select: { id: true } })))
        throw new ServiceException("Login not found.");
    if (typeof username !== "string") return;
    const namesake = await client.appBasicAuth.findFirst({
        where: { appId, username, ...(id ? { id: { not: id as string } } : {}) },
        select: { id: true },
    });
    if (namesake) throw new ServiceException(`There is a login for ${username} already.`);
}

/** Including the one an App without a usable name gets from its ID. */
async function assertUniqueReference(
    client: Prisma.TransactionClient,
    environmentId: string,
    app: { id: string; name: string },
) {
    const reference = referenceName(app);
    const others = await client.app.findMany({
        where: { environmentId, id: { not: app.id } },
        select: { id: true, name: true },
    });
    // The same name is refused by the unique name, with its own message.
    const namesake = others.find((other) => other.name !== app.name && referenceName(other) === reference);
    if (namesake) {
        throw new ServiceException(
            `${namesake.name} already has the reference name ${reference} in this Environment. Choose another name.`,
        );
    }
}

const appService = new AppService();
export default appService;

function invalidateAppCache(app: Pick<App, "id" | "projectId">) {
    liveChanges.publish({ topic: "app", id: app.id, projectId: app.projectId });
}
