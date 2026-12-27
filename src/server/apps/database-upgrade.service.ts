import { randomUUID } from "node:crypto";
import { type DatabaseUpgrade, Prisma, type Task } from "@prisma/client";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import type { DatabaseUpgradeStatus } from "@/shared/model/database-upgrade.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { forgetEmptied } from "../backups/restore-execution.utils";
import { startWalGeneration } from "../backups/wal-generation.utils";
import { ImageStorageBusyException } from "../builds/registry.service";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import appDeploymentService from "../deployments/app-deployment.service";
import imagePullService from "../deployments/image-pull.service";
import rolloutService from "../runtime/rollout.service";
import taskService from "../runtime/task.service";
import volumeService, { countsCopyOnce } from "../runtime/volume.service";
import { imageBytes } from "../runtime/volume.utils";
import volumeSnapshotService from "../runtime/volume-snapshot.service";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { withSessionLock } from "../utils/pg-lock.utils";
import {
    assertCopiesAll,
    dataVolumeOf,
    noRoomToUpgradeWords,
    noSpaceToUpgradeWords,
    startBlockedWords,
    startFailureReason,
} from "./database-upgrade.utils";
import { backupVersionOf, dataPathOf, moveTo, versionsOf } from "./database-version-plan.utils";
import { upgradeFailureReason } from "./postgres-upgrade.utils";
import postgresUpgradeTaskService from "./postgres-upgrade-task.service";

/** An Undo starts at CLONING and ends there. UPGRADING is PostgreSQL's, STARTING every other engine's. */
type Phase = "STOPPING" | "SAVING" | "CLONING" | "UPGRADING" | "STARTING" | "SWAPPED";

export type UpgradeImageWork = {
    kind: "volume.clone";
    source: string;
    payload: { volume: string; snapshot: string; sizeBytes: number; replaces?: string };
};

const STOP_TIMEOUT_MS = 10 * 60_000;
const STEP_TIMEOUT_MS = 60 * 60_000;
/** A Deployment not even requested by then never will be, such as one the App's settings refuse. */
const REQUEST_TIMEOUT_MS = 10 * 60_000;
/** How long after it ended a database left stopped is deployed again, once the request made as it ended had its time. */
const LEFT_STOPPED_MS = { from: 60_000, to: 60 * 60_000 };
/** As long as the snapshot saved first is kept. */
const UNDO_KEPT_MS = 7 * 24 * 3_600_000;
const MIB = 1024 * 1024;
const CONCURRENCY = 4;
/** What an upgrade that waits for room waits to make. */
const IMAGE = "the database's copy";
const MADE = ["READY", "RESIZING"];
type Running = DatabaseUpgrade & { phase: Phase; app: { appType: string } };
type SwappedVolume = { handle: string; serverId: string | null; size: number; imageSize: number | null };

const OF_ITS_ENGINE = { app: { select: { appType: true } } } satisfies Prisma.DatabaseUpgradeInclude;
/** How a Deployment ends without its version running. */
const NOT_STARTED = ["ERROR", "CANCELLED", "SUPERSEDED"];

const heldMegabytes = ({ size, imageSize }: Pick<SwappedVolume, "size" | "imageSize">) =>
    Math.max(size, imageSize ?? 0);
const engineOf = (upgrade: Running) => databaseEngineLabel(upgrade.app.appType);

/**
 * PostgreSQL's data is upgraded by a task on the copy, and only when that succeeded does one transaction give the Volume
 * the copy and the App the major. Another engine takes over the data as it starts, so the Volume and the App change
 * first, the Volume's own image is kept apart, and the upgrade ends with the Deployment that starts the version. Until
 * it ends, a failure deletes the copy and deploys the database again on its own image and version. Undo keeps nothing
 * the database wrote since the upgrade.
 *
 * Each step follows the Agent's report that allows it, and the worker's job takes the steps whose signal was lost. One
 * step of an upgrade runs at a time, across the API and the worker, so none is taken twice.
 */
class DatabaseUpgradeService {
    private readonly turns = new KeyedQueue();

    async status(appId: string): Promise<DatabaseUpgradeStatus> {
        const app = await this.runningApp(appId);
        const versions = versionsOf(app.running);
        if (!versions) return null;
        const latest = await dataAccess.client.databaseUpgrade.findFirst({
            where: { appId },
            orderBy: { createdAt: "desc" },
            select: {
                id: true,
                kind: true,
                fromVersion: true,
                toVersion: true,
                status: true,
                phase: true,
                error: true,
                createdAt: true,
                finishedAt: true,
            },
        });
        const undoable = await this.undoable(appId, app);
        // A database that never ran has no data to upgrade: its version is still only a choice.
        const next = (await this.hasRun(appId)) ? versions.next : undefined;
        return {
            version: versions.release,
            next: next ? { version: next.version, release: next.release } : null,
            blocked: next ? app.blocked : null,
            newest: versions.newest,
            // The column holds what the service writes: these kinds, statuses and phases.
            latest: latest as NonNullable<DatabaseUpgradeStatus>["latest"],
            undo: undoable ? { version: undoable.fromVersion, until: this.undoDeadline(undoable) } : null,
        };
    }

    /**
     * The App with the image its last Deployment runs: one saved since is neither what holds the data nor what an
     * upgrade may start from. PostgreSQL's image follows its major at each Deployment.
     */
    private async runningApp(appId: string, client: Prisma.TransactionClient = dataAccess.client) {
        const app = await client.app.findUniqueOrThrow({
            where: { id: appId },
            select: {
                appType: true,
                postgresMajor: true,
                containerImageSource: true,
                desiredState: true,
                replicas: true,
            },
        });
        const deployed = await client.appDeployment.findFirst({
            where: { appId, status: "APPLIED" },
            orderBy: { sequence: "desc" },
            select: { image: true },
        });
        const image = app.appType === "POSTGRES" ? null : (deployed?.image ?? null);
        const running = image === null ? app : { ...app, containerImageSource: image };
        return { ...app, running, blocked: startBlockedWords(app, running.containerImageSource) };
    }

    async start(appId: string, version: string, requestedBy: string | null) {
        const { default: appService } = await import("./app.service");
        const { running, blocked } = await this.runningApp(appId);
        const { from, to } = moveTo(running, version);
        if (blocked) throw new ServiceException(blocked);
        const app = await appService.getExtendedForExecution(appId);
        const volume = dataVolumeOf(dataPathOf(app.appType, app.variables), app.appVolumes);
        const made = await dataAccess.client.appVolume.findUniqueOrThrow({
            where: { id: volume.id },
            select: { serverId: true, state: true },
        });
        if (!made.serverId || !MADE.includes(made.state)) throw new ServiceException("Deploy the database first.");
        await this.assertServing(appId);
        if (to.image) {
            assertCopiesAll(volume, app.appVolumes);
            await this.assertPulls(app, to.image);
        }
        const upgrade = await this.create(appId, {
            kind: "UPGRADE",
            volumeId: volume.id,
            fromVersion: from.version,
            fromImage: from.image,
            toVersion: to.version,
            toImage: to.image,
            phase: "STOPPING",
            requestedBy,
        });
        await rolloutService.stopAll(appId);
        await this.reconcile(upgrade.id);
        return upgrade;
    }

    /** Read while the database still runs, so an image its registry refuses never stops it. */
    private async assertPulls(app: AppExecutionModel, image: string) {
        const check = await imagePullService.check(app.project.organizationId, app, image, {
            computeId: app.environment.computeId,
            appId: app.id,
        });
        if ("problem" in check) throw new ServiceException(check.message);
    }

    async undo(appId: string, requestedBy: string | null) {
        const upgrade = await this.undoable(appId, await this.runningApp(appId));
        if (!upgrade?.snapshotId)
            throw new ServiceException("The copy saved before the upgrade is no longer kept, so it can't be undone.");
        const undo = await this.create(appId, {
            kind: "UNDO",
            volumeId: upgrade.volumeId,
            fromVersion: upgrade.toVersion,
            fromImage: upgrade.toImage,
            toVersion: upgrade.fromVersion,
            toImage: upgrade.fromImage,
            phase: "CLONING",
            snapshotId: upgrade.snapshotId,
            undoOfId: upgrade.id,
            requestedBy,
        });
        await this.signalVolumeServer(undo);
        return undo;
    }

    /** The last upgrade, while the database runs the version it brought and the copy saved before it is kept. */
    private async undoable(appId: string, app: { postgresMajor: number | null; containerImageSource: string | null }) {
        const upgrade = await dataAccess.client.databaseUpgrade.findFirst({
            where: { appId, kind: { in: ["UPGRADE", "UNDO"] }, status: "COMPLETED" },
            orderBy: { finishedAt: "desc" },
            include: { snapshot: { select: { state: true, volumeId: true, createdAt: true } } },
        });
        const runsIt = upgrade?.toImage
            ? upgrade.toImage === app.containerImageSource
            : upgrade?.toVersion === String(app.postgresMajor);
        const kept =
            upgrade?.kind === "UPGRADE" &&
            runsIt &&
            upgrade.snapshot?.state === "READY" &&
            upgrade.snapshot.volumeId === upgrade.volumeId;
        return kept ? upgrade : undefined;
    }

    private undoDeadline(upgrade: { snapshot: { createdAt: Date } | null }) {
        return new Date((upgrade.snapshot?.createdAt.getTime() ?? 0) + UNDO_KEPT_MS);
    }

    private async hasRun(appId: string) {
        const served = await dataAccess.client.rollout.findFirst({
            where: { appId, acceptedAt: { not: null } },
            select: { id: true },
        });
        return served !== null;
    }

    /** Refused while the database deploys or was never deployed, as enabling an extension is. */
    private async assertServing(appId: string) {
        const rollouts = await dataAccess.client.rollout.findMany({
            where: { appId, OR: [{ acceptedAt: { not: null } }, { endedAt: null }] },
            select: { endedAt: true, acceptedAt: true },
        });
        if (rollouts.some(({ endedAt, acceptedAt }) => !endedAt && !acceptedAt))
            throw new ServiceException("The database is deploying. Try again once the deployment finished.");
        if (!rollouts.some(({ acceptedAt }) => acceptedAt)) throw new ServiceException("Deploy the database first.");
    }

    /**
     * Refuses an upgrade whose Server can't take the Volume's snapshot or its clone. Checked under the App's locks,
     * with nothing left to wait for before the database stops, so one that can't be made never stops it.
     */
    private async assertRoom(client: Prisma.TransactionClient, volumeId: string) {
        const refusal = await volumeSnapshotService.saveRefusal(volumeId, client);
        if (refusal) throw new ServiceException(refusal);
        const { serverId, server, handle, size, imageSize } = await client.appVolume.findUniqueOrThrow({
            where: { id: volumeId },
            select: {
                serverId: true,
                handle: true,
                size: true,
                imageSize: true,
                server: { select: { capabilities: true } },
            },
        });
        if (!serverId || !server) return;
        if (countsCopyOnce(server)) {
            const short = await volumeService.rewriteShortage(client, serverId, handle);
            if (short) throw new ServiceException(noSpaceToUpgradeWords(short.server, short));
            return;
        }
        const short = await volumeService.restoreShortage(client, serverId, {
            imageBytes: imageBytes(Math.max(imageSize ?? 0, size)),
            writtenBytes: 0,
            reserve: 0,
        });
        if (short) throw new ServiceException(noRoomToUpgradeWords(short.server, short));
    }

    private async create(
        appId: string,
        data: Omit<Prisma.DatabaseUpgradeUncheckedCreateInput, "appId" | "activeAppId" | "replacementHandle">,
    ) {
        try {
            const upgrade = await appDeploymentService.withAppLocks([appId], () =>
                dataAccess.client.$transaction(async (tx) => {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${appId}, 0))`;
                    await appDeploymentService.assertNotHeld(appId, tx);
                    if (data.kind === "UPGRADE") {
                        // Stopped or changed since the request was checked.
                        const { blocked } = await this.runningApp(appId, tx);
                        if (blocked) throw new ServiceException(blocked);
                        await this.assertRoom(tx, data.volumeId);
                    }
                    await tx.appDeployment.updateMany({
                        where: { appId, status: { in: ["PENDING", "BUILDING"] } },
                        data: { status: "SUPERSEDED" },
                    });
                    return tx.databaseUpgrade.create({
                        data: { ...data, appId, activeAppId: appId, replacementHandle: randomUUID() },
                    });
                }),
            );
            liveChanges.publish({ topic: "app", id: appId });
            return upgrade;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
                throw new ServiceException("This database is already being upgraded.");
            throw error;
        }
    }

    /** The Agent counts an image queued for deletion until it is gone, so while its room is needed they wait for it. */
    async workFor(serverId: string): Promise<UpgradeImageWork[]> {
        const upgrades = await dataAccess.client.databaseUpgrade.findMany({
            where: { status: "RUNNING", phase: "CLONING", volume: { serverId } },
            orderBy: { createdAt: "asc" },
            select: {
                id: true,
                appId: true,
                error: true,
                replacementHandle: true,
                volume: {
                    select: {
                        handle: true,
                        size: true,
                        imageSize: true,
                        server: { select: { capabilities: true } },
                    },
                },
                snapshot: { select: { name: true, sizeBytes: true } },
            },
        });
        const waiting = upgrades.map((upgrade) => ({
            wait: upgrade.error,
            keep: (from: string | null, to: string | null) => this.keepWait(upgrade, to, from),
        }));
        if (await volumeService.holdsBack(serverId, IMAGE, waiting)) return [];
        return upgrades.flatMap(({ replacementHandle, volume, snapshot }): UpgradeImageWork[] => {
            if (!snapshot) return [];
            const sizeBytes = Math.max(volume.imageSize ?? volume.size, volume.size) * MIB;
            return [
                {
                    kind: "volume.clone",
                    source: `upgrade-clone:${replacementHandle}`,
                    payload: {
                        volume: replacementHandle,
                        snapshot: snapshot.name,
                        sizeBytes: Math.max(sizeBytes, Number(snapshot.sizeBytes ?? 0)),
                        ...(volume.server && countsCopyOnce(volume.server) ? { replaces: volume.handle } : {}),
                    },
                },
            ];
        });
    }

    async isClone(handle: string) {
        const upgrade = await dataAccess.client.databaseUpgrade.findUnique({
            where: { replacementHandle: handle },
            select: { id: true },
        });
        return upgrade !== null;
    }

    async recordClone(serverId: string, handle: string, outcome: { state: string; error: string | null }) {
        const found = await dataAccess.client.databaseUpgrade.findUnique({
            where: { replacementHandle: handle },
            include: OF_ITS_ENGINE,
        });
        if (found?.status !== "RUNNING" || found.phase !== "CLONING") return;
        const upgrade = found as Running;
        if (outcome.state !== "SUCCEEDED") {
            const keep = (wait: string) => this.keepWait(upgrade, wait);
            if (await volumeService.waitForDeletions(serverId, outcome.error, IMAGE, keep)) return;
            await this.fail(
                upgrade,
                `The Server couldn't copy the database's Volume: ${outcome.error ?? "no reason given"}.`,
            );
            return;
        }
        if (upgrade.kind === "UNDO") await this.swap(upgrade);
        else if (upgrade.toImage) await this.startOnCopy(upgrade, upgrade.toImage);
        else await this.moveOn(upgrade.id, "CLONING", { phase: "UPGRADING", error: null });
        await this.reconcile(upgrade.id);
    }

    /** Why it waits for its copy, which its card shows (database-version.tsx), unless it no longer says `from`. */
    private async keepWait(upgrade: { id: string; appId: string }, error: string | null, from?: string | null) {
        const { count } = await dataAccess.client.databaseUpgrade.updateMany({
            where: { id: upgrade.id, status: "RUNNING", phase: "CLONING", error: from },
            data: { error },
        });
        if (count > 0) liveChanges.publish({ topic: "app", id: upgrade.appId });
    }

    async reconcileOpen(): Promise<void> {
        await this.reconcileAll({ status: "RUNNING" });
        await this.startLeftStopped();
    }

    /** Fastploy restarted, or the request failed, right after an upgrade that stopped the database ended. */
    private async startLeftStopped() {
        const ended = await dataAccess.client.databaseUpgrade.findMany({
            where: {
                finishedAt: {
                    gt: new Date(Date.now() - LEFT_STOPPED_MS.to),
                    lt: new Date(Date.now() - LEFT_STOPPED_MS.from),
                },
                // One that ended with its own Deployment runs already, and a failed Undo stopped nothing.
                OR: [
                    { status: "FAILED", kind: "UPGRADE" },
                    { status: "COMPLETED", deploymentId: null },
                ],
            },
            include: OF_ITS_ENGINE,
        });
        await mapConcurrent(ended, CONCURRENCY, async (upgrade) => {
            const requested = await dataAccess.client.appDeployment.count({
                where: { appId: upgrade.appId, createdAt: { gte: upgrade.finishedAt ?? undefined } },
            });
            if (requested === 0) await this.deploy(upgrade as Running);
        });
    }

    /** An Agent reported containers of these Apps stopped. */
    async appsStopped(appIds: string[]): Promise<void> {
        await this.reconcileAll({ status: "RUNNING", phase: "STOPPING", appId: { in: appIds } });
    }

    private async reconcileAll(where: Prisma.DatabaseUpgradeWhereInput): Promise<void> {
        const upgrades = await dataAccess.client.databaseUpgrade.findMany({ where, select: { id: true } });
        await mapConcurrent(upgrades, CONCURRENCY, ({ id }) =>
            this.reconcile(id).catch((error) =>
                console.error("[DatabaseUpgrade] Reconciling an upgrade failed; it retries.", { upgradeId: id, error }),
            ),
        );
    }

    reconcile(upgradeId: string): Promise<void> {
        return this.turns.run(upgradeId, () =>
            withSessionLock(`fastploy:database-upgrade:${upgradeId}`, () => this.reconcileNow(upgradeId)),
        );
    }

    private async reconcileNow(upgradeId: string): Promise<void> {
        const found = await dataAccess.client.databaseUpgrade.findUnique({
            where: { id: upgradeId },
            include: OF_ITS_ENGINE,
        });
        if (found?.status !== "RUNNING") return;
        const upgrade = found as Running;
        const step = {
            STOPPING: () => this.reconcileStopping(upgrade),
            SAVING: () => this.reconcileSaving(upgrade),
            CLONING: () => this.reconcileWaiting(upgrade, "The Volume's Server didn't copy the Volume within an hour."),
            UPGRADING: () => this.reconcileTask(upgrade),
            STARTING: () => this.reconcileStarting(upgrade),
            SWAPPED: async () => undefined,
        }[upgrade.phase];
        await step();
    }

    private async reconcileStopping(upgrade: Running) {
        if (!(await rolloutService.isStopped(upgrade.appId))) {
            if (upgrade.updatedAt.getTime() < Date.now() - STOP_TIMEOUT_MS)
                await this.fail(upgrade, "The database didn't stop within 10 minutes.");
            return;
        }
        try {
            const serverId = await dataAccess.client.$transaction(async (tx) => {
                const claimed = await tx.databaseUpgrade.updateMany({
                    where: { id: upgrade.id, status: "RUNNING", phase: "STOPPING" },
                    data: { phase: "SAVING" },
                });
                if (claimed.count !== 1) return undefined;
                const snapshot = await volumeSnapshotService.take(tx, upgrade.volumeId, "PRE_UPGRADE");
                await tx.databaseUpgrade.update({ where: { id: upgrade.id }, data: { snapshotId: snapshot.id } });
                return snapshot.serverId;
            });
            if (!serverId) return;
            signalNodeWork(serverId);
            liveChanges.publish({ topic: "app", id: upgrade.appId });
        } catch (error) {
            await this.fail(upgrade, error instanceof ServiceException ? error.message : "Saving the Volume failed.");
        }
    }

    private async reconcileSaving(upgrade: Running) {
        const snapshot = upgrade.snapshotId
            ? await dataAccess.client.volumeSnapshot.findUnique({
                  where: { id: upgrade.snapshotId },
                  select: { state: true, error: true },
              })
            : null;
        if (snapshot?.state === "PENDING")
            return this.reconcileWaiting(upgrade, "The Volume's Server didn't save the Volume within an hour.");
        if (snapshot?.state !== "READY")
            return this.fail(upgrade, `Saving the Volume failed: ${snapshot?.error ?? "the copy is gone"}.`);
        await this.moveOn(upgrade.id, "SAVING", { phase: "CLONING" });
        await this.signalVolumeServer(upgrade);
    }

    private async reconcileWaiting(upgrade: Running, timedOut: string) {
        if (upgrade.updatedAt.getTime() < Date.now() - STEP_TIMEOUT_MS) await this.fail(upgrade, timedOut);
    }

    private async reconcileTask(upgrade: Running) {
        const task = upgrade.taskId ? await dataAccess.client.task.findUnique({ where: { id: upgrade.taskId } }) : null;
        if (!task) {
            await this.startTask(upgrade).catch((error: unknown) =>
                error instanceof ImageStorageBusyException
                    ? this.reconcileWaiting(upgrade, "The Compute's image storage stayed busy for an hour.")
                    : this.fail(
                          upgrade,
                          error instanceof ServiceException
                              ? `Couldn't start the upgrade: ${error.message}`
                              : "Couldn't start the upgrade on your Compute.",
                      ),
            );
            return;
        }
        if (!task.finishedAt) {
            if (postgresUpgradeTaskService.isPastDeadline(task)) {
                await taskService.cancel(task.id);
                await this.fail(upgrade, "The upgrade ran past its 6-hour limit.");
            }
            return;
        }
        await this.recordTaskEnd(upgrade, task);
    }

    private async startTask(upgrade: Running) {
        const task = await postgresUpgradeTaskService.start(upgrade);
        await this.moveOn(upgrade.id, "UPGRADING", { taskId: task.id });
    }

    private async recordTaskEnd(upgrade: Running, task: Task) {
        if (task.state !== "SUCCEEDED") {
            const reason = upgradeFailureReason(task);
            await this.fail(upgrade, `The upgrade failed: ${reason.replace(/\.?$/, ".")}`);
            return;
        }
        await this.swap(upgrade);
    }

    /** The database is stopped, and its next Deployment runs the version it moves to on the copy. */
    private async startOnCopy(upgrade: Running, image: string) {
        const deploymentId = randomUUID();
        const started = await dataAccess.client.$transaction(async (tx) => {
            const previous = await this.takeCopy(tx, upgrade);
            const claimed = await tx.databaseUpgrade.updateMany({
                where: { id: upgrade.id, status: "RUNNING", phase: "CLONING" },
                data: { phase: "STARTING", previousHandle: previous.handle, deploymentId, error: null },
            });
            // Thrown to undo the copy taken above.
            if (claimed.count !== 1) throw new ServiceException("The upgrade moved on meanwhile.");
            await tx.app.update({ where: { id: upgrade.appId }, data: { containerImageSource: image } });
            return { ...upgrade, phase: "STARTING" as const, deploymentId };
        });
        liveChanges.publish({ topic: "app", id: upgrade.appId });
        await this.deploy(started, deploymentId);
    }

    private async reconcileStarting(upgrade: Running) {
        const deployment = await this.startingDeployment(upgrade);
        if (deployment?.status === "APPLIED") return this.complete(upgrade);
        const version = `${engineOf(upgrade)} ${upgrade.toVersion}`;
        if (deployment && NOT_STARTED.includes(deployment.status))
            return this.fail(upgrade, `${version} didn't start: ${startFailureReason(deployment)}`);
        if (deployment) return;
        // Requested right after the swap, unless Fastploy restarted in between or the request failed.
        const refused = await this.deploy(upgrade, upgrade.deploymentId ?? undefined);
        const late = upgrade.updatedAt.getTime() < Date.now() - REQUEST_TIMEOUT_MS;
        if (late && !(await this.startingDeployment(upgrade)))
            await this.fail(
                upgrade,
                `${version} didn't start: ${refused ?? "Fastploy couldn't request its Deployment."}`,
            );
    }

    private async startingDeployment({ deploymentId }: Running) {
        if (!deploymentId) return null;
        return dataAccess.client.appDeployment.findUnique({
            where: { id: deploymentId },
            select: { status: true, errorMessage: true },
        });
    }

    /**
     * Whether the Deployment starts the version a running upgrade moves to: the upgrade alone puts the database's own
     * data back with its version when that ends without running.
     */
    async startsWith(deploymentId: string) {
        const upgrade = await dataAccess.client.databaseUpgrade.findUnique({
            where: { deploymentId },
            select: { id: true },
        });
        return upgrade?.id;
    }

    /** The Volume's image as it was is deleted once the version runs on the copy. */
    private async complete(upgrade: Running) {
        const finishedAt = new Date();
        const serverId = await dataAccess.client.$transaction(async (tx) => {
            if (!(await this.claimEnd(tx, upgrade, finishedAt))) return undefined;
            const volume = await tx.appVolume.findUniqueOrThrow({ where: { id: upgrade.volumeId } });
            if (upgrade.previousHandle) await this.deleteImage(tx, { ...volume, handle: upgrade.previousHandle });
            await this.followVersion(tx, upgrade, finishedAt);
            return volume.serverId;
        });
        if (serverId) signalNodeWork(serverId);
        liveChanges.publish({ topic: "app", id: upgrade.appId });
    }

    /** The old image's deletion waits for the containers still mounting it to stop. */
    private async swap(upgrade: Running) {
        const finishedAt = new Date();
        const swapped = await dataAccess.client.$transaction(async (tx) => {
            if (!(await this.claimEnd(tx, upgrade, finishedAt))) return undefined;
            const previous = await this.takeCopy(tx, upgrade);
            await this.deleteImage(tx, previous);
            await tx.app.update({
                where: { id: upgrade.appId },
                data: upgrade.toImage
                    ? { containerImageSource: upgrade.toImage }
                    : { postgresMajor: Number(upgrade.toVersion) },
            });
            await this.followVersion(tx, upgrade, finishedAt);
            const saved =
                upgrade.kind === "UNDO" &&
                (await tx.volumeSnapshot.findUnique({ where: { id: upgrade.snapshotId ?? "" } }));
            if (saved) await forgetEmptied(tx, upgrade.appId, saved.createdAt);
            return previous.serverId;
        });
        if (swapped === undefined) return;
        if (swapped) signalNodeWork(swapped);
        liveChanges.publish({ topic: "app", id: upgrade.appId });
        await this.deploy(upgrade);
    }

    private async claimEnd(tx: Prisma.TransactionClient, upgrade: Running, finishedAt: Date) {
        const claimed = await tx.databaseUpgrade.updateMany({
            where: { id: upgrade.id, status: "RUNNING", phase: upgrade.phase },
            data: { status: "COMPLETED", phase: "SWAPPED", activeAppId: null, finishedAt, error: null },
        });
        return claimed.count === 1;
    }

    /** The Volume as it was before it took the copy. */
    private async takeCopy(tx: Prisma.TransactionClient, upgrade: Running): Promise<SwappedVolume> {
        const volume = await tx.appVolume.findUniqueOrThrow({
            where: { id: upgrade.volumeId },
            select: { handle: true, serverId: true, size: true, imageSize: true },
        });
        await tx.appVolume.update({
            where: { id: upgrade.volumeId },
            data: {
                handle: upgrade.replacementHandle,
                state: "READY",
                stateError: null,
                imageSize: heldMegabytes(volume),
            },
        });
        return volume;
    }

    private async deleteImage(tx: Prisma.TransactionClient, volume: SwappedVolume) {
        const { handle, serverId } = volume;
        const sizeBytes = BigInt(imageBytes(heldMegabytes(volume)));
        if (serverId) await tx.volumeDeletion.create({ data: { handle, serverId, sizeBytes } });
    }

    private async followVersion(tx: Prisma.TransactionClient, upgrade: Running, at: Date) {
        const databaseVersion = backupVersionOf(upgrade.app.appType, {
            version: upgrade.toVersion,
            image: upgrade.toImage,
        });
        await tx.backupPolicy.updateMany({
            where: { appId: upgrade.appId, kind: { not: "VOLUME" } },
            data: { databaseVersion },
        });
        await startWalGeneration(tx, upgrade.appId, at);
    }

    private async fail(upgrade: Running, error: string) {
        const asBefore = `The database goes back to ${engineOf(upgrade)} ${upgrade.fromVersion}, as it was.`;
        const message = `${error.replace(/\.?$/, ".")} ${upgrade.kind === "UNDO" ? "Nothing was changed." : asBefore}`;
        const failed = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.databaseUpgrade.updateMany({
                where: { id: upgrade.id, status: "RUNNING", phase: upgrade.phase },
                data: { status: "FAILED", activeAppId: null, finishedAt: new Date(), error: message },
            });
            if (claimed.count !== 1) return undefined;
            const volume = await tx.appVolume.findUnique({
                where: { id: upgrade.volumeId },
                select: { serverId: true, size: true, imageSize: true },
            });
            if (volume && ["CLONING", "UPGRADING", "STARTING"].includes(upgrade.phase))
                await this.deleteImage(tx, { ...volume, handle: upgrade.replacementHandle });
            if (upgrade.phase === "STARTING") await this.returnOwnImage(tx, upgrade);
            // Nothing to undo: the copy saved first goes.
            if (upgrade.kind === "UPGRADE" && upgrade.snapshotId)
                await tx.volumeSnapshot.updateMany({ where: { id: upgrade.snapshotId }, data: { state: "DELETING" } });
            return { serverId: volume?.serverId ?? null };
        });
        if (!failed) return;
        if (failed.serverId) signalNodeWork(failed.serverId);
        if (upgrade.taskId) await taskService.cancel(upgrade.taskId);
        liveChanges.publish({ topic: "app", id: upgrade.appId });
        // An Undo stopped nothing; an upgrade stopped the database, which runs again on the version it had.
        if (upgrade.kind === "UPGRADE") await this.deploy(upgrade);
    }

    /** At the size it was saved at: the copy may have been made larger, for a size its next Deployment was to give it. */
    private async returnOwnImage(tx: Prisma.TransactionClient, upgrade: Running) {
        const saved = await tx.volumeSnapshot.findUnique({
            where: { id: upgrade.snapshotId ?? "" },
            select: { sizeBytes: true },
        });
        await tx.appVolume.update({
            where: { id: upgrade.volumeId },
            data: {
                handle: upgrade.previousHandle ?? undefined,
                imageSize: saved?.sizeBytes ? Math.floor(Number(saved.sizeBytes) / MIB) : undefined,
            },
        });
        await tx.app.update({ where: { id: upgrade.appId }, data: { containerImageSource: upgrade.fromImage } });
    }

    /** Why it was refused, when it was: the worker's job requests it again. */
    private async deploy(upgrade: Running, deploymentId?: string): Promise<string | undefined> {
        const { default: appService } = await import("./app.service");
        return appService
            .buildAndDeploy(upgrade.appId, false, deploymentId, undefined, {
                trigger: "settings",
                triggeredBy: upgrade.requestedBy,
            })
            .then(() => undefined)
            .catch((error: unknown) => {
                console.error("[DatabaseUpgrade] The database was not deployed again.", {
                    upgradeId: upgrade.id,
                    error,
                });
                return error instanceof ServiceException ? error.message : undefined;
            });
    }

    private async moveOn(upgradeId: string, phase: Phase, data: Prisma.DatabaseUpgradeUpdateManyMutationInput) {
        await dataAccess.client.databaseUpgrade.updateMany({
            where: { id: upgradeId, status: "RUNNING", phase },
            data,
        });
    }

    private async signalVolumeServer(upgrade: Pick<DatabaseUpgrade, "volumeId" | "appId">) {
        const volume = await dataAccess.client.appVolume.findUnique({
            where: { id: upgrade.volumeId },
            select: { serverId: true },
        });
        if (volume?.serverId) signalNodeWork(volume.serverId);
        liveChanges.publish({ topic: "app", id: upgrade.appId });
    }
}

const databaseUpgradeService = new DatabaseUpgradeService();
export default databaseUpgradeService;
