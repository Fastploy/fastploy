import { AsyncLocalStorage } from "node:async_hooks";
import { type AppDeployment, Prisma } from "@prisma/client";
import * as z from "zod";
import { type AppExecutionModel, AppExecutionZodModel } from "@/shared/model/app-extended.model";
import {
    type DeploymentOrigin,
    type DeploymentStage,
    deploymentStage,
    deploymentTriggerZodModel,
    runsEarlierDeployment,
} from "@/shared/model/deployment-info.model";
import { DEFAULT_FILE_PATH } from "@/shared/model/fastploy-file.model";
import {
    DeploymentFailedException,
    DeploymentRetryingError,
    ServiceException,
} from "@/shared/model/service.exception.model";
import { gitCommitUrl } from "@/shared/utils/git-source.utils";
import dataAccess from "../adapters/db.client";
import alertService from "../alerts/alert.service";
import type { BuiltImage } from "../builds/registry.service";
import githubDeploymentService from "../connections/github-deployment.service";
import notificationService from "../platform/notification.service";
import environmentService from "../projects/environment.service";
import { recordedErrorMessage } from "../utils/api-response.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { withDeadline } from "../utils/deadline.utils";
import { withLease } from "../utils/lease.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { serviceBlock } from "./file-source.utils";
import { SNAPSHOT_COMMAND_KEYS, snapshotCommands } from "./snapshot-command.utils";

/**
 * One change to an App at a time, in any process. The queue keeps this process to one waiting holder per App; a lease
 * holds the App against other processes, with no transaction open while the change asks the App's Servers. The database
 * state owns restart recovery.
 */
type LockScope = Map<string, { active: boolean; signal: AbortSignal }>;
const executionQueues = new Map<string, Promise<void>>();
const lockScope = new AsyncLocalStorage<LockScope>();

/** Longer than any change, build start or rollout wait holds an App; one that hangs past it frees the App. */
const APP_LOCK_DEADLINE_MS = 10 * 60_000;

/**
 * Each reservation first waits for its App's advisory lock, held by another reservation or a cancel until its
 * transaction ends, so Prisma's default 5 seconds ran out whenever two met. A Stack's deployment reserves each service
 * in one such transaction.
 */
export const RESERVATION_TRANSACTION = { timeout: 60_000 };
const RECENT_REQUESTS = 20;

export const OPEN_DEPLOYMENTS = ["PENDING", "BUILDING", "DEPLOYING"];
/** A run may still be working on them. */
const UNSTARTED = ["PENDING", "BUILDING"];
const KEPT_SNAPSHOTS = 20;
/** How long a request that keeps failing with an error that may pass is tried again before it fails. */
const RETRY_MINUTES = 10;

/**
 * One that cannot succeed fails at once. Other errors may pass, such as an offline Agent, so the request stays open for
 * recovery and nobody is told it failed until it has failed for RETRY_MINUTES.
 */
function attemptFailure(error: unknown, failingSince: Date | null, now = new Date()) {
    const reason = recordedErrorMessage(error);
    if (error instanceof DeploymentFailedException)
        return { errorMessage: reason, status: "ERROR", failedStage: error.stage };
    const since = failingSince ?? now;
    if (now.getTime() - since.getTime() < RETRY_MINUTES * 60_000) return { errorMessage: reason, failingSince: since };
    return {
        errorMessage: `Fastploy tried again for ${RETRY_MINUTES} minutes and gave up: ${reason}`,
        status: "ERROR",
        failedStage: "CONFIG",
    };
}

const activeRestore = { restoreRuns: { some: { activeTargetKey: { not: null } } } } satisfies Prisma.AppWhereInput;
const restoredVolume = {
    restoreRuns: { some: { activeTargetKey: { not: null } } },
} satisfies Prisma.AppVolumeWhereInput;

/**
 * A running PostgreSQL upgrade; an active restore of it, of a Volume it keeps or attaches, of a Volume attached from
 * one of its Volumes, or of an App across such a share; or a Volume it keeps or attaches moving to another Server.
 */
const heldApp = [
    { postgresUpgrades: { some: { activeAppId: { not: null } } } },
    activeRestore,
    {
        appVolumes: {
            some: {
                OR: [
                    restoredVolume,
                    { movingSince: { not: null } },
                    { sharedVolumes: { some: { OR: [restoredVolume, { app: activeRestore }] } } },
                    { sharedVolume: { OR: [restoredVolume, { app: activeRestore }, { movingSince: { not: null } }] } },
                ],
            },
        },
    },
] satisfies Prisma.AppWhereInput[];

export class AppDeploymentService {
    async reserve(
        appId: string,
        id: string,
        forceBuild: boolean,
        origin: DeploymentOrigin,
        snapshot: (tx: Prisma.TransactionClient) => Promise<AppExecutionModel>,
    ): Promise<AppDeployment> {
        return this.withAppLock(appId, () =>
            dataAccess.client.$transaction(
                (tx) => this.reserveUnlocked(tx, appId, id, forceBuild, origin, snapshot),
                RESERVATION_TRANSACTION,
            ),
        );
    }

    async reserveInTransaction(
        tx: Prisma.TransactionClient,
        appId: string,
        id: string,
        forceBuild: boolean,
        origin: DeploymentOrigin,
        snapshot: (tx: Prisma.TransactionClient) => Promise<AppExecutionModel>,
    ): Promise<AppDeployment> {
        return this.reserveUnlocked(tx, appId, id, forceBuild, origin, snapshot);
    }

    /**
     * A rollback, or a cancel that puts it back, as opposed to a retry, runs the image that deployment built while the
     * registry has it, so it never builds because the original was forced to.
     */
    async reserveRetryInTransaction(
        tx: Prisma.TransactionClient,
        appId: string,
        previousId: string,
        id: string,
        origin: DeploymentOrigin,
    ) {
        const previous = await tx.appDeployment.findFirst({ where: { id: previousId, appId } });
        if (!previous)
            throw new ServiceException(
                "The original deployment configuration is unavailable. Create a new release instead.",
            );
        const rollback = runsEarlierDeployment(origin.trigger);
        await this.reserveUnlocked(tx, appId, id, !rollback && previous.forceBuild, origin, async () =>
            decodeAppDeploymentSnapshot(previous.encryptedApp),
        );
        // The same Zeeli Vault version and image digest too, so a rollback delivers what it delivered then.
        return tx.appDeployment.update({
            where: { id },
            data: {
                gitCommitHash: previous.gitCommitHash,
                gitCommitMessage: previous.gitCommitMessage,
                imageDigest: previous.imageDigest,
                // An open request's build keeps its image in the registry until the rollback ran it.
                buildJobName: rollback ? previous.buildJobName : undefined,
                buildDigest: rollback ? previous.buildDigest : undefined,
                buildFingerprint: rollback ? previous.buildFingerprint : undefined,
                vaultVersion: previous.vaultVersion,
                vaultEnvironmentId: previous.vaultEnvironmentId,
            },
        });
    }

    private async reserveUnlocked(
        tx: Prisma.TransactionClient,
        appId: string,
        id: string,
        forceBuild: boolean,
        origin: DeploymentOrigin,
        snapshot: (tx: Prisma.TransactionClient) => Promise<AppExecutionModel>,
    ): Promise<AppDeployment> {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${appId}, 0))`;
        await this.assertNotHeld(appId, tx);
        const existing = await tx.appDeployment.findUnique({ where: { id } });
        if (existing) {
            if (existing.appId !== appId) throw new ServiceException("Deployment belongs to another App.");
            return existing;
        }
        const app = await snapshot(tx);
        if (app.id !== appId) throw new ServiceException("Deployment input belongs to another App.");
        const image = app.sourceType === "CONTAINER" ? app.containerImageSource : null;
        const created = await tx.appDeployment.create({
            data: {
                id,
                appId,
                forceBuild,
                image,
                encryptedApp: encodeApp(app),
                trigger: origin.trigger,
                triggeredBy: origin.triggeredBy,
            },
        });
        // Only an App's latest request ever runs. Older ones still open, even a rollout under way, say so now
        // instead of reading as queued or deploying until the new one is live.
        await tx.appDeployment.updateMany({
            where: { appId, sequence: { lt: created.sequence }, status: { in: OPEN_DEPLOYMENTS } },
            data: { status: "SUPERSEDED", errorMessage: null },
        });
        return created;
    }

    /**
     * Applying leaves it DEPLOYING: the rollout monitor ends it once every Replica runs, or with the reason they
     * cannot.
     */
    async run(
        appId: string,
        id: string,
        /** PENDING: it waits for the worker, which runs it again once its images are copied. */
        operation: (app: AppExecutionModel, request: AppDeployment) => Promise<"PENDING" | "BUILDING" | "DEPLOYING">,
    ): Promise<void> {
        await this.withAppLock(appId, async () => {
            const client = dataAccess.client;
            const request = await client.appDeployment.findUnique({ where: { id } });
            if (!request || request.appId !== appId) return;
            if (!UNSTARTED.includes(request.status)) return;
            // Every write below is conditional: a request cancelled meanwhile stays cancelled, and the cancellation
            // undoes what this run started once it holds the App.
            const unstarted = { id, status: { in: UNSTARTED } };
            const latest = await client.appDeployment.findFirst({ where: { appId }, orderBy: { sequence: "desc" } });
            if (latest?.id !== id) {
                await client.appDeployment.updateMany({
                    where: unstarted,
                    data: { status: "SUPERSEDED", errorMessage: null },
                });
                appChanged(appId);
                return;
            }
            await this.assertNotHeld(appId);
            try {
                const status = await operation(decodeAppDeploymentSnapshot(request.encryptedApp), request);
                const { count } = await client.appDeployment.updateMany({
                    where: unstarted,
                    data: { status, errorMessage: null, failingSince: null },
                });
                if (count > 0) {
                    void githubDeploymentService.reportAppDeployment(id);
                    appChanged(appId);
                }
            } catch (error) {
                const data = attemptFailure(error, request.failingSince);
                const { count } = await client.appDeployment.updateMany({ where: unstarted, data });
                // The request stays open and the worker runs it again: its callers retry on this error, and a
                // request a person made answers that the Deployment started.
                if (!("status" in data)) throw new DeploymentRetryingError(id, error);
                if (count > 0) {
                    appChanged(appId);
                    const { errorMessage } = data;
                    await alertService.openForApp(appId, "DEPLOYMENT_FAILED", errorMessage, "deployments");
                    announce({ appId, deploymentId: id, succeeded: false, detail: errorMessage });
                }
                throw error;
            }
        });
    }

    async failBuild(appId: string, id: string, buildJobName: string, reason: string) {
        await this.failUnstarted({ id, appId, buildJobName }, reason, "BUILD");
    }

    /** The worker copies them outside the App's lock, so a cancel never waits for a copy. */
    async awaitImageCopy(id: string) {
        await dataAccess.client.appDeployment.updateMany({
            where: { id, status: "PENDING", imageCopyStartedAt: null },
            data: { imageCopyStartedAt: new Date() },
        });
    }

    async endImageCopy(appId: string, id: string, failure?: string) {
        if (failure) {
            await this.failUnstarted({ id, appId }, failure, "IMAGE");
            return;
        }
        await dataAccess.client.appDeployment.updateMany({
            where: { id, appId },
            data: { imageCopyStartedAt: null, imageStorageBusySince: null },
        });
        appChanged(appId);
    }

    /** Null once the image storage is free and the copy starts. */
    async imageStorageBusy(appId: string, id: string, since: Date | null) {
        await dataAccess.client.appDeployment.updateMany({
            where: { id, appId, status: "PENDING" },
            data: { imageStorageBusySince: since },
        });
        appChanged(appId);
    }

    /** Waiting for the worker's copy of their images, which a worker that stopped meanwhile starts again. */
    async getAwaitingImageCopy() {
        return dataAccess.client.appDeployment.findMany({
            where: { status: "PENDING", imageCopyStartedAt: { not: null } },
            orderBy: { sequence: "asc" },
            select: { id: true, appId: true },
        });
    }

    /** Whether a Deployment on the Compute waits for its images, which the release's copy steps aside for. */
    async awaitsImageCopy(computeId: string) {
        const waiting = await dataAccess.client.appDeployment.findFirst({
            where: { status: "PENDING", imageCopyStartedAt: { not: null }, app: { environment: { computeId } } },
            select: { id: true },
        });
        return waiting !== null;
    }

    private async failUnstarted(
        where: { id: string; appId: string; buildJobName?: string },
        reason: string,
        stage: DeploymentStage,
    ) {
        const { id, appId } = where;
        await this.withAppLock(appId, async () => {
            const failed = await dataAccess.client.appDeployment.updateMany({
                where: { ...where, status: { in: UNSTARTED } },
                data: { status: "ERROR", errorMessage: reason, failedStage: stage },
            });
            if (failed.count === 0) return;
            appChanged(appId);
            announce({ appId, deploymentId: id, succeeded: false, detail: reason });
            await alertService.openForApp(appId, "DEPLOYMENT_FAILED", reason, "deployments");
        });
    }

    /** False when it had already ended, such as when a newer request replaced it. */
    async finishRollout(appId: string, id: string, failure?: string, stage: DeploymentStage = "ROLLOUT") {
        const { count } = await dataAccess.client.appDeployment.updateMany({
            where: { id, appId, status: "DEPLOYING" },
            data: failure
                ? { status: "ERROR", errorMessage: failure, failedStage: stage }
                : { status: "APPLIED", errorMessage: null, failedStage: null },
        });
        if (count === 0) return false;
        appChanged(appId);
        announce({ appId, deploymentId: id, succeeded: !failure, detail: failure });
        if (failure) await alertService.openForApp(appId, "DEPLOYMENT_FAILED", failure, "deployments");
        else await alertService.resolveForApp(appId, "DEPLOYMENT_FAILED");
        // A rollout that failed may still have run the App or placed its Volumes.
        await environmentService.markDeployed(appId);
        return true;
    }

    /**
     * A start or a restart rolls the Deployment the App runs out again; its request is open until that rollout ends,
     * so it says how this attempt ended.
     */
    async reopenRollout(appId: string, id: string) {
        await dataAccess.client.appDeployment.updateMany({
            where: { id, appId, status: { in: ["APPLIED", "ERROR", "SUPERSEDED"] } },
            data: { status: "DEPLOYING", errorMessage: null, failedStage: null },
        });
        appChanged(appId);
    }

    async supersedeRollout(appId: string, id: string) {
        await dataAccess.client.appDeployment.updateMany({
            where: { id, appId, status: "DEPLOYING" },
            data: { status: "SUPERSEDED", errorMessage: null },
        });
        appChanged(appId);
        await environmentService.markDeployed(appId);
    }

    /** False when it has moved on meanwhile. */
    async markCancelled(appId: string, id: string, cancelledBy: string, from: string[]) {
        const { count } = await dataAccess.client.appDeployment.updateMany({
            where: { id, appId, status: { in: from } },
            data: { status: "CANCELLED", cancelledBy, errorMessage: null, failingSince: null },
        });
        if (count > 0) appChanged(appId);
        return count > 0;
    }

    /** A rollout whose cancellation could not put the previous version back goes on, as it did before. */
    async reopenCancelledRollout(appId: string, id: string) {
        await dataAccess.client.appDeployment.updateMany({
            where: { id, appId, status: "CANCELLED" },
            data: { status: "DEPLOYING", cancelledBy: null },
        });
        appChanged(appId);
    }

    async cancelPending<T>(appId: string, operation: () => Promise<T>): Promise<T> {
        return this.withAppLock(appId, async () => {
            await dataAccess.client.$transaction(async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${appId}, 0))`;
                await this.assertNotHeld(appId, tx);
                await tx.appDeployment.updateMany({
                    where: { appId, status: { in: OPEN_DEPLOYMENTS } },
                    data: { status: "SUPERSEDED", errorMessage: null },
                });
            }, RESERVATION_TRANSACTION);
            appChanged(appId);
            return operation();
        });
    }

    async pinRevision(id: string, gitCommitHash: string, gitCommitMessage: string) {
        await dataAccess.client.appDeployment.updateMany({
            where: { id, gitCommitHash: null },
            data: { gitCommitHash, gitCommitMessage },
        });
    }

    /**
     * `buildFingerprint` is undefined when the Deployment already has it, such as a rollback's; `reused` when the image
     * is an earlier build's, so its history never shows a build it did not run.
     */
    async recordBuild(id: string, { tag, digest }: BuiltImage, buildFingerprint?: string, reused = false) {
        await dataAccess.client.appDeployment.updateMany({
            where: { id },
            data: {
                buildJobName: tag,
                buildDigest: digest,
                buildFingerprint,
                buildWaitsForId: null,
                imageReusedAt: reused ? new Date() : null,
            },
        });
    }

    /** A run that found the image it named gone no longer reuses it, whatever an earlier run decided. */
    async forgetImageReuse(id: string) {
        await dataAccess.client.appDeployment.updateMany({ where: { id }, data: { imageReusedAt: null } });
    }

    /** It has no build Job meanwhile, so no other request ever waits for it. */
    async waitForBuild(id: string, sourceId: string) {
        await dataAccess.client.appDeployment.update({
            where: { id },
            data: { buildWaitsForId: sourceId, buildJobName: null, buildDigest: null, imageReusedAt: null },
        });
    }

    /** Each is cleared first so that only one caller resumes it. */
    async claimBuildWaiters(waits: Prisma.AppDeploymentWhereInput) {
        const waiters = await dataAccess.client.appDeployment.findMany({
            where: { ...waits, status: { in: UNSTARTED } },
            orderBy: { sequence: "asc" },
            select: { id: true, appId: true, forceBuild: true, buildWaitsForId: true },
        });
        const claimed = await Promise.all(
            waiters.map(async (waiter) => {
                const { count } = await dataAccess.client.appDeployment.updateMany({
                    where: { id: waiter.id, buildWaitsForId: waiter.buildWaitsForId },
                    data: { buildWaitsForId: null },
                });
                return count > 0 ? [waiter] : [];
            }),
        );
        return claimed.flat();
    }

    /** Undefined for an image App or before one runs. */
    async getRunningRevision(appId: string) {
        const running = await dataAccess.client.appDeployment.findFirst({
            where: { appId, status: "APPLIED" },
            orderBy: { sequence: "desc" },
            select: { gitCommitHash: true, gitCommitMessage: true },
        });
        if (!running?.gitCommitHash) return undefined;
        return { gitCommitHash: running.gitCommitHash, gitCommitMessage: running.gitCommitMessage ?? "" };
    }

    /**
     * The commit the running Deployment was built from, with the branch and repository it was built from, which the
     * App's settings may have moved on from since, and its page where its host has one.
     */
    async getRunningCommit(appId: string) {
        const running = await dataAccess.client.appDeployment.findFirst({
            where: { appId, status: "APPLIED", gitCommitHash: { not: null } },
            orderBy: { sequence: "desc" },
            select: { gitCommitHash: true, encryptedApp: true },
        });
        if (!running?.gitCommitHash) return undefined;
        const hash = running.gitCommitHash;
        const built = decodeComparableSnapshot(running.encryptedApp);
        return { hash, branch: built?.gitBranch ?? undefined, url: built && gitCommitUrl(built, hash) };
    }

    /** Decides the tab its panel opens on. */
    async hasAny(appId: string) {
        return (await dataAccess.client.appDeployment.findFirst({ where: { appId }, select: { id: true } })) !== null;
    }

    /**
     * So secret values an App no longer uses are not kept forever. Roll back offers only the Deployments that keep
     * their snapshot; an open or running Deployment keeps its own, however old.
     */
    async forgetOldSnapshots() {
        return dataAccess.client.$executeRaw`
            UPDATE "AppDeployment" SET "encryptedApp" = NULL WHERE id IN (
                SELECT id FROM (
                    SELECT id, status, "encryptedApp",
                        row_number() OVER (PARTITION BY "appId" ORDER BY sequence DESC) AS newest
                    FROM "AppDeployment"
                ) ranked
                WHERE newest > ${KEPT_SNAPSHOTS} AND "encryptedApp" IS NOT NULL
                    AND status NOT IN (${Prisma.join([...OPEN_DEPLOYMENTS, "APPLIED"])})
            )`;
    }

    /** With `deploymentId`, that Deployment too, however old, so asking for one that exists always finds it. */
    async getRecentRequests(appId: string, deploymentId?: string) {
        const select = {
            id: true,
            status: true,
            createdAt: true,
            gitCommitHash: true,
            gitCommitMessage: true,
            buildJobName: true,
            imageReusedAt: true,
            imageCopyStartedAt: true,
            imageStorageBusySince: true,
        };
        const [recent, requested] = await Promise.all([
            dataAccess.client.appDeployment.findMany({
                where: { appId },
                orderBy: { sequence: "desc" },
                take: RECENT_REQUESTS,
                select,
            }),
            deploymentId
                ? dataAccess.client.appDeployment.findFirst({ where: { id: deploymentId, appId }, select })
                : null,
        ]);
        return requested && !recent.some(({ id }) => id === requested.id) ? [...recent, requested] : recent;
    }

    async getRecords(appId: string, deploymentIds: string[]) {
        const records = await dataAccess.client.appDeployment.findMany({
            where: { appId, id: { in: deploymentIds } },
            select: {
                id: true,
                status: true,
                errorMessage: true,
                failedStage: true,
                image: true,
                imageDigest: true,
                vaultDigest: true,
                vaultVersion: true,
                vaultProjectName: true,
                vaultEnvironmentName: true,
                trigger: true,
                triggeredBy: true,
                cancelledBy: true,
                createdAt: true,
            },
        });
        return new Map(
            records.map((record) => [
                record.id,
                {
                    status: record.status,
                    errorMessage: record.errorMessage,
                    failedStage: deploymentStage(record.failedStage) ?? undefined,
                    image: record.image ?? undefined,
                    imageDigest: record.imageDigest ?? undefined,
                    vault: record.vaultDigest
                        ? {
                              version: record.vaultVersion ?? 0,
                              projectName: record.vaultProjectName ?? "",
                              environmentName: record.vaultEnvironmentName ?? "",
                          }
                        : undefined,
                    trigger: deploymentTriggerZodModel.safeParse(record.trigger).data,
                    triggeredBy: record.triggeredBy ?? undefined,
                    cancelledBy: record.cancelledBy ?? undefined,
                    requestedAt: record.createdAt,
                },
            ]),
        );
    }

    /**
     * The file as the last Stack deployment before it applied it, with a link to the service's block on GitHub.
     * Undefined for an App no fastploy.yaml declared by then.
     */
    async getFileSource(appId: string, deploymentId: string) {
        const deployment = await dataAccess.client.appDeployment.findFirst({
            where: { id: deploymentId, appId },
            select: { createdAt: true },
        });
        if (!deployment) return undefined;
        const applied = await dataAccess.client.stackDeploymentApp.findFirst({
            where: {
                appId,
                createdAt: { lte: deployment.createdAt },
                stackDeployment: { stack: { configurationMode: "FILE" } },
            },
            orderBy: { createdAt: "desc" },
            select: {
                stackMember: { select: { serviceName: true } },
                stackDeployment: {
                    select: {
                        release: { select: { encryptedSourceYaml: true, sourceCommitSha: true } },
                        stack: {
                            select: { githubRepositoryOwner: true, githubRepositoryName: true, sourcePath: true },
                        },
                    },
                },
            },
        });
        if (!applied) return undefined;
        const { release, stack } = applied.stackDeployment;
        const service = applied.stackMember.serviceName;
        const block = serviceBlock(CryptoUtils.decrypt(release.encryptedSourceYaml), service);
        const path = stack.sourcePath ?? DEFAULT_FILE_PATH;
        const commit = release.sourceCommitSha ?? undefined;
        const repository =
            stack.githubRepositoryOwner && `${stack.githubRepositoryOwner}/${stack.githubRepositoryName}`;
        const url =
            repository && commit
                ? `https://github.com/${repository}/blob/${commit}/${path}${block ? `#L${block.line}` : ""}`
                : undefined;
        return { service, path, commit, url, keys: block?.keys ?? [] };
    }

    async getRecentForOrganization(organizationId: string, take = 200) {
        return dataAccess.client.appDeployment.findMany({
            where: { app: { project: { organizationId } } },
            orderBy: { sequence: "desc" },
            take,
            select: {
                id: true,
                appId: true,
                status: true,
                forceBuild: true,
                buildJobName: true,
                gitCommitHash: true,
                image: true,
                imageDigest: true,
                gitCommitMessage: true,
                errorMessage: true,
                trigger: true,
                triggeredBy: true,
                createdAt: true,
                app: {
                    select: {
                        name: true,
                        gitBranch: true,
                        projectId: true,
                        environmentId: true,
                        project: { select: { id: true, name: true } },
                        environment: { select: { name: true } },
                    },
                },
            },
        });
    }

    async getPendingForCompute(computeId: string, includeBuilding = true) {
        const pending = await dataAccess.client.appDeployment.findMany({
            where: {
                status: { in: includeBuilding ? ["PENDING", "BUILDING"] : ["PENDING"] },
                // The worker's image copy runs those on.
                imageCopyStartedAt: null,
                app: {
                    environment: { computeId },
                },
            },
            orderBy: { sequence: "asc" },
            select: {
                id: true,
                appId: true,
                forceBuild: true,
                app: { select: { stackDeploymentApps: { select: { deploymentId: true } } } },
            },
        });
        return pending
            .filter((request) => !request.app.stackDeploymentApps.some((child) => child.deploymentId === request.id))
            .map(({ id, appId, forceBuild }) => ({ id, appId, forceBuild }));
    }

    /** One query for the common case, where nothing holds the App; the reason is looked up only when something does. */
    async assertNotHeld(appId: string, tx?: Prisma.TransactionClient): Promise<void> {
        const client = tx ?? dataAccess.client;
        const held = await client.app.findFirst({ where: { id: appId, OR: heldApp }, select: { id: true } });
        if (!held) return;
        const upgrading = await client.postgresUpgrade.findUnique({
            where: { activeAppId: appId },
            select: { id: true },
        });
        if (upgrading)
            throw new ServiceException(
                "This database is being upgraded. Try again once the upgrade finished, which takes a few minutes.",
            );
        const moving = await client.appVolume.findFirst({
            where: { movingSince: { not: null }, OR: [{ appId }, { sharedVolumes: { some: { appId } } }] },
            select: { id: true },
        });
        throw new ServiceException(
            moving
                ? "A Volume of this App is moving to another Server, and the App stays stopped until it moved. Change the App once the move ended."
                : "This App or its shared storage has an active Restore. Finish or cancel the Restore before changing the App.",
        );
    }

    async withMutableApp<T>(appId: string, operation: () => Promise<T>, tx?: Prisma.TransactionClient): Promise<T> {
        return this.withMutableApps([appId], operation, tx);
    }

    async withMutableApps<T>(appIds: string[], operation: () => Promise<T>, tx?: Prisma.TransactionClient): Promise<T> {
        const operationWithRestoreCheck = async () => {
            for (const appId of [...new Set(appIds)].sort()) {
                // Advisory locks are taken one at a time in sorted order, so two transactions never deadlock, on one transaction connection
                if (tx) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${appId}, 0))`;
                await this.assertNotHeld(appId, tx);
            }
            return operation();
        };
        // An external transaction retains its DB locks until commit. Re-entering
        // the JS queue could deadlock against Restore admission waiting on that transaction.
        return tx ? operationWithRestoreCheck() : this.withAppLocks(appIds, operationWithRestoreCheck);
    }

    /** How a restore, a Volume move or a restore on another Server claims its Apps. */
    async inTransactionHolding<T>(
        appIds: string[],
        operation: (tx: Prisma.TransactionClient) => Promise<T>,
    ): Promise<T> {
        return this.withAppLocks(appIds, () =>
            dataAccess.client.$transaction((tx) => this.withMutableApps(appIds, () => operation(tx), tx)),
        );
    }

    async withAppLocks<T>(appIds: string[], operation: () => Promise<T>): Promise<T> {
        const sorted = [...new Set(appIds)].sort();
        const acquire = (index: number): Promise<T> => {
            const appId = sorted[index];
            return appId === undefined ? operation() : this.withAppLock(appId, () => acquire(index + 1));
        };
        return acquire(0);
    }

    /**
     * The signal aborts once the App's lease is lost: work that must not run unless the App is held, such as deleting
     * Volumes, checks it first; the operation then fails with a `LockLostError` anyway.
     */
    async withAppLock<T>(appId: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const outer = lockScope.getStore()?.get(appId);
        if (outer?.active) return operation(outer.signal);
        const previous = executionQueues.get(appId) ?? Promise.resolve();
        const release = Promise.withResolvers<void>();
        const tail = previous.then(() => release.promise);
        executionQueues.set(appId, tail);
        await previous;
        const held = new Map(lockScope.getStore());
        let owner: { active: boolean; signal: AbortSignal } | undefined;
        try {
            return await withLease(`fastploy:app:${appId}`, ({ signal }) =>
                withDeadline(
                    lockScope.run(held, () => {
                        owner = { active: true, signal };
                        held.set(appId, owner);
                        return operation(signal);
                    }),
                    APP_LOCK_DEADLINE_MS,
                    "This did not finish within 10 minutes. Try again.",
                ),
            );
        } finally {
            if (owner) owner.active = false;
            release.resolve();
            if (executionQueues.get(appId) === tail) executionQueues.delete(appId);
        }
    }
}

/** The worker makes most of these changes; the API's Socket.IO hears of them through PostgreSQL. */
function appChanged(appId: string) {
    liveChanges.publish({ topic: "app", id: appId });
}

/** Without waiting for either. */
function announce(outcome: Parameters<typeof notificationService.deploymentFinished>[0]) {
    void notificationService.deploymentFinished(outcome);
    void githubDeploymentService.reportAppDeployment(outcome.deploymentId);
}

function encodeApp(app: AppExecutionModel): string {
    return CryptoUtils.encrypt(
        JSON.stringify(app, function (key, value) {
            const original = this[key];
            return original instanceof Date ? { $date: original.toISOString() } : value;
        }),
    );
}

/** One too old to keep them (`forgetOldSnapshots`) cannot run again. */
export function decodeAppDeploymentSnapshot(encrypted: string | null): AppExecutionModel {
    if (encrypted === null)
        throw new ServiceException("That Deployment is too old to run again: its settings are no longer kept.");
    const value: unknown = JSON.parse(CryptoUtils.decrypt(encrypted), (_key, item) => {
        if (item && typeof item === "object" && Object.keys(item).length === 1 && typeof item.$date === "string") {
            return new Date(item.$date);
        }
        return item;
    });
    return AppExecutionZodModel.parse(withCurrentNames(value));
}

/**
 * What a Deployment ran, to compare the App's settings with. A forgotten snapshot, or one older than the models can
 * read (written before Volumes had a handle), compares as none: the App shows as changed and its page still loads.
 * Running one stays refused by {@link decodeAppDeploymentSnapshot}.
 */
export function decodeComparableSnapshot(encrypted: string | null): AppExecutionModel | undefined {
    if (encrypted === null) return undefined;
    try {
        return decodeAppDeploymentSnapshot(encrypted);
    } catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
        console.warn(
            `[Deployments] A snapshot no longer decodes at ${error.issues.map(({ path }) => path.join(".")).join(", ")}.`,
        );
        return undefined;
    }
}

/**
 * Snapshots are encrypted, so a database migration cannot rename their keys; older snapshots get the current names
 * here.
 */
const RENAMED_SNAPSHOT_KEYS: [string, string][] = [
    ["routes", "domains"],
    ["appPortExposures", "publicPorts"],
    ["publicHostname", "publicDomain"],
];

function withCurrentNames(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    const snapshot: Record<string, unknown> = { ...value };
    for (const [before, after] of RENAMED_SNAPSHOT_KEYS)
        if (before in snapshot && !(after in snapshot)) {
            snapshot[after] = snapshot[before];
            delete snapshot[before];
        }
    if (Array.isArray(snapshot.publicPorts)) snapshot.publicPorts = snapshot.publicPorts.map(withPublicPort);
    if (SNAPSHOT_COMMAND_KEYS.some((key) => key in snapshot)) {
        Object.assign(snapshot, snapshotCommands(snapshot));
        for (const key of SNAPSHOT_COMMAND_KEYS) delete snapshot[key];
    }
    return snapshot;
}

/** AppPortExposure.externalPort became publicPort, the same number. */
function withPublicPort(port: unknown): unknown {
    if (!port || typeof port !== "object" || !("externalPort" in port) || "publicPort" in port) return port;
    const { externalPort, ...rest } = port;
    return { ...rest, publicPort: externalPort };
}

const appDeploymentService = new AppDeploymentService();
export default appDeploymentService;
