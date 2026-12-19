import { randomUUID } from "node:crypto";
import { type PostgresUpgrade, Prisma, type Task } from "@prisma/client";
import type { PostgresUpgradeStatus } from "@/shared/model/postgres-database.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import {
    isPostgresMajor,
    nextPostgresMajor,
    type PostgresMajor,
    postgresVersion,
    withRequiredExtensions,
} from "@/shared/postgres/postgres-catalog";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import backupPolicyUtils from "../backups/backup-policy.utils";
import { forgetEmptied } from "../backups/restore-execution.utils";
import { startWalGeneration } from "../backups/wal-generation.utils";
import { ImageStorageBusyException } from "../builds/registry.service";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import appDeploymentService from "../deployments/app-deployment.service";
import rolloutService from "../runtime/rollout.service";
import taskService from "../runtime/task.service";
import volumeService from "../runtime/volume.service";
import { imageBytes } from "../runtime/volume.utils";
import volumeSnapshotService from "../runtime/volume-snapshot.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { withSessionLock } from "../utils/pg-lock.utils";
import { AppTemplateUtils } from "./app-template.utils";
import { postgresUpgradeContainer, postgresUpgradeImages } from "./managed-postgres.utils";
import postgresImageMirrorService from "./postgres-image-mirror.service";
import { isManagedPostgresImage, postgresBaseImage } from "./postgres-images";
import {
    DEFAULT_PGDATA,
    dataVolumeOf,
    noRoomToUpgradeWords,
    upgradeFailureReason,
    upgradeTaskSource,
} from "./postgres-upgrade.utils";

/** An Undo starts at CLONING. */
type Phase = "STOPPING" | "SAVING" | "CLONING" | "UPGRADING" | "SWAPPED";

export type UpgradeImageWork = {
    kind: "volume.clone";
    source: string;
    payload: { volume: string; snapshot: string; sizeBytes: number };
};

/** pg_upgrade --link takes minutes, ANALYZE of what lacks statistics more on a big one. */
const UPGRADE_TIMEOUT_SECONDS = 6 * 3_600;
const DEADLINE_GRACE_MS = 15 * 60_000;
const STOP_TIMEOUT_MS = 10 * 60_000;
const STEP_TIMEOUT_MS = 60 * 60_000;
/** As long as the snapshot saved first is kept. */
const UNDO_KEPT_MS = 7 * 24 * 3_600_000;
const MIB = 1024 * 1024;
const CONCURRENCY = 4;
/** What an upgrade that waits for room waits to make. */
const IMAGE = "the database's copy";
const MADE = ["READY", "RESIZING"];
/** The official image runs PostgreSQL as this user when a spec names none. */
const POSTGRES_IMAGE_USER = { uid: 999, gid: 999 };

const BACK_ON = (major: number) => `The database runs PostgreSQL ${major} again, as it was.`;

type Running = PostgresUpgrade & { phase: Phase };

function offered(major: PostgresMajor) {
    const next = nextPostgresMajor(major);
    if (!next) return undefined;
    try {
        postgresBaseImage(next);
        return next;
    } catch {
        return undefined;
    }
}

/**
 * Only when the task succeeded does one transaction give the Volume the new image and the App the new major; until then
 * a failure deletes the clone and deploys the database again on its old major. Undo keeps nothing the database wrote
 * since the upgrade.
 *
 * Each step follows the Agent's report that allows it, and the worker's job takes the steps whose signal was lost. One
 * step of an upgrade runs at a time, across the API and the worker, so none is taken twice.
 */
class PostgresUpgradeService {
    private readonly turns = new KeyedQueue();

    async status(appId: string): Promise<PostgresUpgradeStatus> {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: { appType: true, postgresMajor: true, containerImageSource: true },
        });
        if (app.appType !== "POSTGRES" || !isPostgresMajor(app.postgresMajor)) return null;
        // A database that never ran has no data to upgrade: its version is still only a choice.
        const upgradable = isManagedPostgresImage(app.containerImageSource) && (await this.hasRun(appId));
        const next = upgradable ? offered(app.postgresMajor) : undefined;
        const latest = await dataAccess.client.postgresUpgrade.findFirst({
            where: { appId },
            orderBy: { createdAt: "desc" },
            select: {
                id: true,
                kind: true,
                fromMajor: true,
                toMajor: true,
                status: true,
                phase: true,
                error: true,
                createdAt: true,
                finishedAt: true,
            },
        });
        const undoable = await this.undoable(appId, app.postgresMajor);
        return {
            major: app.postgresMajor,
            version: postgresVersion(app.postgresMajor),
            next: next ? { major: next, version: postgresVersion(next) } : null,
            // The column holds what the service writes: these kinds, statuses and phases.
            latest: latest as NonNullable<PostgresUpgradeStatus>["latest"],
            undo: undoable ? { upgradeId: undoable.id, until: this.undoDeadline(undoable) } : null,
        };
    }

    async start(appId: string, major: number, requestedBy: string | null) {
        const { default: appService } = await import("./app.service");
        const app = await appService.getExtendedForExecution(appId);
        const from = app.postgresMajor;
        if (app.appType !== "POSTGRES" || !isPostgresMajor(from) || !isManagedPostgresImage(app.containerImageSource))
            throw new ServiceException("Only Fastploy's PostgreSQL databases upgrade in place.");
        const to = nextPostgresMajor(from);
        if (!to) throw new ServiceException(`PostgreSQL ${from} is the newest version Fastploy runs.`);
        if (major !== to) throw new ServiceException(`This database upgrades to PostgreSQL ${to} next.`);
        postgresBaseImage(to);
        const pgdata = app.variables.PGDATA || DEFAULT_PGDATA;
        const volume = dataVolumeOf(pgdata, app.appVolumes);
        const made = await dataAccess.client.appVolume.findUniqueOrThrow({
            where: { id: volume.id },
            select: { serverId: true, state: true },
        });
        if (!made.serverId || !MADE.includes(made.state)) throw new ServiceException("Deploy the database first.");
        await this.assertServing(appId);
        const upgrade = await this.create(appId, {
            kind: "UPGRADE",
            volumeId: volume.id,
            fromMajor: from,
            toMajor: to,
            phase: "STOPPING",
            requestedBy,
        });
        await rolloutService.stopAll(appId);
        await this.reconcile(upgrade.id);
        return upgrade;
    }

    async undo(appId: string, requestedBy: string | null) {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: { postgresMajor: true },
        });
        const upgrade = await this.undoable(appId, app.postgresMajor);
        if (!upgrade?.snapshotId)
            throw new ServiceException("The copy saved before the upgrade is no longer kept, so it can't be undone.");
        const undo = await this.create(appId, {
            kind: "UNDO",
            volumeId: upgrade.volumeId,
            fromMajor: upgrade.toMajor,
            toMajor: upgrade.fromMajor,
            phase: "CLONING",
            snapshotId: upgrade.snapshotId,
            undoOfId: upgrade.id,
            requestedBy,
        });
        await this.signalVolumeServer(undo);
        return undo;
    }

    private async undoable(appId: string, major: number | null) {
        const upgrade = await dataAccess.client.postgresUpgrade.findFirst({
            where: { appId, kind: { in: ["UPGRADE", "UNDO"] }, status: "COMPLETED" },
            orderBy: { finishedAt: "desc" },
            include: { snapshot: { select: { state: true, volumeId: true, createdAt: true } } },
        });
        const kept =
            upgrade?.kind === "UPGRADE" &&
            upgrade.toMajor === major &&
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
        const { serverId, size, imageSize } = await client.appVolume.findUniqueOrThrow({
            where: { id: volumeId },
            select: { serverId: true, size: true, imageSize: true },
        });
        const needed = { imageBytes: imageBytes(Math.max(imageSize ?? 0, size)), writtenBytes: 0, reserve: 0 };
        const short = serverId && (await volumeService.restoreShortage(client, serverId, needed));
        if (short) throw new ServiceException(noRoomToUpgradeWords(short.server, short));
    }

    private async create(
        appId: string,
        data: Omit<Prisma.PostgresUpgradeUncheckedCreateInput, "appId" | "activeAppId" | "replacementHandle">,
    ) {
        try {
            const upgrade = await appDeploymentService.withAppLocks([appId], () =>
                dataAccess.client.$transaction(async (tx) => {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${appId}, 0))`;
                    await appDeploymentService.assertNotHeld(appId, tx);
                    if (data.kind === "UPGRADE") await this.assertRoom(tx, data.volumeId);
                    await tx.appDeployment.updateMany({
                        where: { appId, status: { in: ["PENDING", "BUILDING"] } },
                        data: { status: "SUPERSEDED" },
                    });
                    return tx.postgresUpgrade.create({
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
        const upgrades = await dataAccess.client.postgresUpgrade.findMany({
            where: { status: "RUNNING", phase: "CLONING", volume: { serverId } },
            orderBy: { createdAt: "asc" },
            select: {
                id: true,
                appId: true,
                error: true,
                replacementHandle: true,
                volume: { select: { size: true, imageSize: true } },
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
                    },
                },
            ];
        });
    }

    async isClone(handle: string) {
        const upgrade = await dataAccess.client.postgresUpgrade.findUnique({
            where: { replacementHandle: handle },
            select: { id: true },
        });
        return upgrade !== null;
    }

    async recordClone(serverId: string, handle: string, outcome: { state: string; error: string | null }) {
        const found = await dataAccess.client.postgresUpgrade.findUnique({ where: { replacementHandle: handle } });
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
        const next: Phase = upgrade.kind === "UNDO" ? "SWAPPED" : "UPGRADING";
        if (next === "SWAPPED") await this.swap(upgrade, "CLONING");
        else await this.moveOn(upgrade.id, "CLONING", { phase: next, error: null });
        await this.reconcile(upgrade.id);
    }

    /** Why it waits for its copy, which its card shows (postgres-version.tsx), unless it no longer says `from`. */
    private async keepWait(upgrade: { id: string; appId: string }, error: string | null, from?: string | null) {
        const { count } = await dataAccess.client.postgresUpgrade.updateMany({
            where: { id: upgrade.id, status: "RUNNING", phase: "CLONING", error: from },
            data: { error },
        });
        if (count > 0) liveChanges.publish({ topic: "app", id: upgrade.appId });
    }

    async reconcileOpen(): Promise<void> {
        await this.reconcileAll({ status: "RUNNING" });
    }

    /** An Agent reported containers of these Apps stopped. */
    async appsStopped(appIds: string[]): Promise<void> {
        await this.reconcileAll({ status: "RUNNING", phase: "STOPPING", appId: { in: appIds } });
    }

    private async reconcileAll(where: Prisma.PostgresUpgradeWhereInput): Promise<void> {
        const upgrades = await dataAccess.client.postgresUpgrade.findMany({ where, select: { id: true } });
        await mapConcurrent(upgrades, CONCURRENCY, ({ id }) =>
            this.reconcile(id).catch((error) =>
                console.error("[PostgresUpgrade] Reconciling an upgrade failed; it retries.", { upgradeId: id, error }),
            ),
        );
    }

    reconcile(upgradeId: string): Promise<void> {
        return this.turns.run(upgradeId, () =>
            withSessionLock(`fastploy:postgres-upgrade:${upgradeId}`, () => this.reconcileNow(upgradeId)),
        );
    }

    private async reconcileNow(upgradeId: string): Promise<void> {
        const found = await dataAccess.client.postgresUpgrade.findUnique({ where: { id: upgradeId } });
        if (found?.status !== "RUNNING") return;
        const upgrade = found as Running;
        const step = {
            STOPPING: () => this.reconcileStopping(upgrade),
            SAVING: () => this.reconcileSaving(upgrade),
            CLONING: () => this.reconcileWaiting(upgrade, "The Volume's Server didn't copy the Volume within an hour."),
            UPGRADING: () => this.reconcileTask(upgrade),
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
                const claimed = await tx.postgresUpgrade.updateMany({
                    where: { id: upgrade.id, status: "RUNNING", phase: "STOPPING" },
                    data: { phase: "SAVING" },
                });
                if (claimed.count !== 1) return undefined;
                const snapshot = await volumeSnapshotService.take(tx, upgrade.volumeId, "PRE_UPGRADE");
                await tx.postgresUpgrade.update({ where: { id: upgrade.id }, data: { snapshotId: snapshot.id } });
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
            if (task.createdAt.getTime() < Date.now() - UPGRADE_TIMEOUT_SECONDS * 1_000 - DEADLINE_GRACE_MS) {
                await taskService.cancel(task.id);
                await this.fail(upgrade, "The upgrade ran past its 6-hour limit.");
            }
            return;
        }
        await this.recordTaskEnd(upgrade, task);
    }

    private async startTask(upgrade: Running): Promise<Task> {
        const { default: appService } = await import("./app.service");
        const app = await appService.getExtendedForExecution(upgrade.appId);
        const volume = await dataAccess.client.appVolume.findUniqueOrThrow({
            where: { id: upgrade.volumeId },
            select: { serverId: true, containerMountPath: true },
        });
        if (!volume.serverId) throw new ServiceException("The database's Volume is on no Server.");
        const running = await dataAccess.client.appDeployment.findFirst({
            where: { appId: upgrade.appId, status: "APPLIED" },
            orderBy: { createdAt: "desc" },
            select: { id: true, postgresExtensions: true },
        });
        const spec = running ? await workloadDesiredService.specOf(running.id) : undefined;
        const database = AppTemplateUtils.getDatabaseModelFromApp(app);
        const from = {
            major: upgrade.fromMajor as PostgresMajor,
            extensions: withRequiredExtensions([...app.postgresExtensions, ...(running?.postgresExtensions ?? [])]),
        };
        const to = upgrade.toMajor as PostgresMajor;
        await postgresImageMirrorService.ensure(app.environment.computeId, postgresUpgradeImages({ from, to }));
        const task = await taskService.startOwn({
            appId: upgrade.appId,
            source: upgradeTaskSource(upgrade.id),
            timeoutSeconds: UPGRADE_TIMEOUT_SECONDS,
            placement: { serverId: volume.serverId },
            needs: [],
            main: postgresUpgradeContainer({
                from,
                to,
                volume: { handle: upgrade.replacementHandle, path: volume.containerMountPath },
                user: spec?.user ?? POSTGRES_IMAGE_USER,
                variables: {
                    PGDATA: app.variables.PGDATA || DEFAULT_PGDATA,
                    POSTGRES_USER: database.username,
                    POSTGRES_DB: database.databaseName,
                },
            }),
            sidecars: [],
        });
        await this.moveOn(upgrade.id, "UPGRADING", { taskId: task.id });
        return task;
    }

    private async recordTaskEnd(upgrade: Running, task: Task) {
        if (task.state !== "SUCCEEDED") {
            const reason = upgradeFailureReason(task);
            await this.fail(upgrade, `The upgrade failed: ${reason.replace(/\.?$/, ".")}`);
            return;
        }
        await this.swap(upgrade, "UPGRADING");
    }

    /** The old image's deletion waits for the containers still mounting it to stop. */
    private async swap(upgrade: Running, from: Phase) {
        const finishedAt = new Date();
        const version = backupPolicyUtils.databaseSource("POSTGRES", postgresBaseImage(upgrade.toMajor)).version;
        const swapped = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.postgresUpgrade.updateMany({
                where: { id: upgrade.id, status: "RUNNING", phase: from },
                data: { status: "COMPLETED", phase: "SWAPPED", activeAppId: null, finishedAt, error: null },
            });
            if (claimed.count !== 1) return undefined;
            const volume = await tx.appVolume.findUniqueOrThrow({
                where: { id: upgrade.volumeId },
                select: { handle: true, serverId: true, size: true, imageSize: true },
            });
            const imageSize = Math.max(volume.size, volume.imageSize ?? 0);
            await tx.appVolume.update({
                where: { id: upgrade.volumeId },
                data: { handle: upgrade.replacementHandle, state: "READY", stateError: null, imageSize },
            });
            if (volume.serverId)
                await tx.volumeDeletion.create({
                    data: {
                        handle: volume.handle,
                        serverId: volume.serverId,
                        sizeBytes: BigInt(imageBytes(imageSize)),
                    },
                });
            await tx.app.update({ where: { id: upgrade.appId }, data: { postgresMajor: upgrade.toMajor } });
            await tx.backupPolicy.updateMany({
                where: { appId: upgrade.appId, kind: { not: "VOLUME" } },
                data: { databaseVersion: version },
            });
            await startWalGeneration(tx, upgrade.appId, finishedAt);
            const saved =
                upgrade.kind === "UNDO" &&
                (await tx.volumeSnapshot.findUnique({ where: { id: upgrade.snapshotId ?? "" } }));
            if (saved) await forgetEmptied(tx, upgrade.appId, saved.createdAt);
            return volume.serverId;
        });
        if (swapped === undefined) return;
        if (swapped) signalNodeWork(swapped);
        liveChanges.publish({ topic: "app", id: upgrade.appId });
        await this.deploy(upgrade);
    }

    private async fail(upgrade: Running, error: string) {
        const message =
            upgrade.kind === "UNDO" ? `${error} Nothing was changed.` : `${error} ${BACK_ON(upgrade.fromMajor)}`;
        const failed = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.postgresUpgrade.updateMany({
                where: { id: upgrade.id, status: "RUNNING", phase: { not: "SWAPPED" } },
                data: { status: "FAILED", activeAppId: null, finishedAt: new Date(), error: message },
            });
            if (claimed.count !== 1) return undefined;
            const volume = await tx.appVolume.findUnique({
                where: { id: upgrade.volumeId },
                select: { serverId: true, size: true, imageSize: true },
            });
            if (volume?.serverId && ["CLONING", "UPGRADING"].includes(upgrade.phase))
                await tx.volumeDeletion.create({
                    data: {
                        handle: upgrade.replacementHandle,
                        serverId: volume.serverId,
                        sizeBytes: BigInt(imageBytes(Math.max(volume.size, volume.imageSize ?? 0))),
                    },
                });
            // Nothing to undo: the copy saved first goes.
            if (upgrade.kind === "UPGRADE" && upgrade.snapshotId)
                await tx.volumeSnapshot.updateMany({ where: { id: upgrade.snapshotId }, data: { state: "DELETING" } });
            return { serverId: volume?.serverId ?? null };
        });
        if (!failed) return;
        if (failed.serverId) signalNodeWork(failed.serverId);
        if (upgrade.taskId) await taskService.cancel(upgrade.taskId);
        liveChanges.publish({ topic: "app", id: upgrade.appId });
        // An Undo stopped nothing; an upgrade stopped the database, which now runs again on its old major.
        if (upgrade.kind === "UPGRADE") await this.deploy(upgrade);
    }

    private async deploy(upgrade: Running) {
        const { default: appService } = await import("./app.service");
        await appService
            .buildAndDeploy(upgrade.appId, false, undefined, undefined, {
                trigger: "settings",
                triggeredBy: upgrade.requestedBy,
            })
            .catch((error: unknown) =>
                console.error("[PostgresUpgrade] The database was not deployed again.", {
                    upgradeId: upgrade.id,
                    error,
                }),
            );
    }

    private async moveOn(upgradeId: string, phase: Phase, data: Prisma.PostgresUpgradeUpdateManyMutationInput) {
        await dataAccess.client.postgresUpgrade.updateMany({
            where: { id: upgradeId, status: "RUNNING", phase },
            data,
        });
    }

    private async signalVolumeServer(upgrade: Pick<PostgresUpgrade, "volumeId" | "appId">) {
        const volume = await dataAccess.client.appVolume.findUnique({
            where: { id: upgrade.volumeId },
            select: { serverId: true },
        });
        if (volume?.serverId) signalNodeWork(volume.serverId);
        liveChanges.publish({ topic: "app", id: upgrade.appId });
    }
}

const postgresUpgradeService = new PostgresUpgradeService();
export default postgresUpgradeService;
