import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import connectionPoolerService from "../apps/connection-pooler.service";
import { AgeSealUtils } from "../compute/age-seal.utils";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import appDeploymentService from "../deployments/app-deployment.service";
import { liveChanges } from "../utils/live-changes.utils";
import { tryWithSessionLock, withSessionLock } from "../utils/pg-lock.utils";
import controlPlaneRestoreService from "./control-plane-restore.service";
import rolloutService from "./rollout.service";
import { startAppsAgain } from "./start-apps-again.utils";
import taskService from "./task.service";
import volumeService from "./volume.service";
import { imageBytes, type StorageReport } from "./volume.utils";
import {
    copiesLive,
    copyProgress,
    type GroupVolume,
    groupRefusal,
    type MoveFacts,
    type MoveNeeds,
    type MovePhase,
    type MoveTarget,
    moveGroup,
    nextMoveStep,
    OPEN_MOVE,
    SCHEDULE_GRACE_MS,
    SOURCE_KEPT_MS,
    sourceRefusal,
    targetRefusal,
} from "./volume-move.utils";

const CONCURRENCY = 4;

/** The longest a target downloads an image for a move. */
const IMAGE_TIMEOUT_SECONDS = 3_600;
const imageSource = (moveId: string, appId: string) => `volume-move-image:${moveId}:${appId}`;

const moveLock = (moveId: string) => `fastploy:volume-move:${moveId}`;

const serverSelect = {
    id: true,
    name: true,
    status: true,
    roles: true,
    schedulable: true,
    lostAt: true,
    meshAddress: true,
    storageReport: true,
    agentSessions: { where: { closedAt: null }, select: { capabilities: true }, take: 1 },
} as const;

type ServerRow = Prisma.ComputeNodeGetPayload<{ select: typeof serverSelect }>;

type MoveServer = MoveTarget & {
    /** Whether a Volume can leave it while its Apps run. */
    live: boolean;
};

const asServer = (
    { agentSessions: [session], storageReport, ...server }: ServerRow,
    room: Pick<MoveTarget, "roomBytes" | "spareBytes">,
): MoveServer => ({
    ...server,
    capabilities: session?.capabilities ?? null,
    live: copiesLive((storageReport as StorageReport | null)?.filesystem),
    ...room,
});

type MovedVolume = GroupVolume & { size: number; imageSize: number | null; handle: string };

/** The larger size a deploy would grow it to counts. */
const imageMegabytes = (volume: { size: number; imageSize: number | null }) =>
    Math.max(volume.size, volume.imageSize ?? 0);

/**
 * A move copies its Volumes while their Apps run, stops them only for what changed since, and starts them on the target.
 * Until the swap transaction nothing about the Volumes changed, and anything that goes wrong ends the move back on the
 * source. So a move ends on the target or on the source, never on neither or both.
 *
 * Each step follows the Agent's report that allows it, and the worker's job takes the steps whose signal was lost.
 */
class VolumeMoveService {
    async optionsFor(organizationId: string, volumeId: string) {
        const { volume, group, groupVolumes } = await this.groupOf(organizationId, volumeId);
        const sourceServerId = volume.serverId;
        const appNames = await dataAccess.client.app.findMany({
            where: { id: { in: group.appIds } },
            select: { id: true, name: true },
            orderBy: { name: "asc" },
        });
        const servers = await this.serversOf(volume.app.environment.computeId);
        const needs = await this.needsOf(groupVolumes, group.appIds);
        const source = servers.find(({ id }) => id === sourceServerId);
        return {
            move: await this.openMoveOf(volumeId, servers),
            live: source?.live ?? true,
            copyBytes: needs.writtenBytes ?? null,
            volumes: group.volumes.map(({ id, containerMountPath, appId }) => ({
                id,
                containerMountPath,
                appName: appNames.find((app) => app.id === appId)?.name ?? "",
            })),
            apps: appNames,
            serverName: source?.name ?? null,
            refusal: groupRefusal(group.volumes, sourceServerId) ?? null,
            targets: servers
                .filter(({ id }) => id !== sourceServerId)
                .map((target) => ({
                    id: target.id,
                    name: target.name,
                    roomBytes: target.roomBytes,
                    refusal: targetRefusal(target, sourceServerId ?? "", needs) ?? null,
                })),
        };
    }

    /** The Volume's move under way, or the one that waits for its time. */
    private async openMoveOf(volumeId: string, servers: MoveServer[]) {
        const move = await dataAccess.client.volumeMove.findFirst({
            where: {
                phase: { in: [...OPEN_MOVE, "SCHEDULED"] },
                OR: [{ volumeId }, { copies: { some: { volumeId } } }],
            },
            // One under way before one that waits.
            orderBy: [{ startsAt: { sort: "asc", nulls: "first" } }],
            include: { copies: { select: { sourceHandle: true, targetHandle: true } } },
        });
        if (!move) return null;
        const written = await volumeService.allocatedOn(dataAccess.client, [move.sourceServerId, move.targetServerId]);
        return {
            phase: move.phase as Extract<MovePhase, "SCHEDULED" | "COPYING" | "STOPPING" | "FINISHING">,
            live: move.live,
            targetName: servers.find(({ id }) => id === move.targetServerId)?.name ?? "another Server",
            startsAt: move.startsAt,
            ...copyProgress(
                move.copies.map(({ sourceHandle, targetHandle }) => ({
                    source: written.get(sourceHandle),
                    target: written.get(targetHandle),
                })),
            ),
        };
    }

    /** At `startsAt`, the move is checked again as one asked for then. */
    async start(organizationId: string, volumeId: string, targetServerId: string, startsAt?: Date | null) {
        const { volume, group, groupVolumes } = await this.groupOf(organizationId, volumeId);
        const computeId = volume.app.environment.computeId;
        const sourceServerId = volume.serverId;
        const refusal = groupRefusal(group.volumes, sourceServerId);
        if (refusal || !sourceServerId) throw new ServiceException(refusal ?? "This Volume is not on a Server.");
        if (await controlPlaneRestoreService.held(computeId))
            throw new ServiceException(
                "Fastploy is catching up with your Servers after a restore of its database. Move the Volume once they all reported, in a few minutes.",
            );
        const servers = await this.serversOf(computeId);
        const source = servers.find(({ id }) => id === sourceServerId);
        const target = servers.find(({ id }) => id === targetServerId);
        if (!source) throw new ServiceException("The Server this Volume is on was removed.");
        if (!target) throw new ServiceException("Choose a Server of this Volume's Compute.");
        const unusable =
            sourceRefusal(source) ?? targetRefusal(target, source.id, await this.needsOf(groupVolumes, group.appIds));
        if (unusable) throw new ServiceException(unusable);
        const plan = {
            computeId,
            volumeId,
            sourceServerId: source.id,
            targetServerId: target.id,
            appIds: group.appIds,
        };
        if (startsAt && startsAt > new Date()) return this.schedule(plan, startsAt);
        const move = await this.reserve({ ...plan, live: source.live }, groupVolumes);
        this.changed(plan);
        await this.reconcile(move.id).catch((error: unknown) =>
            console.error("[VolumeMove] The move did not start yet; it tries again.", { error }),
        );
        return move;
    }

    /** One a Volume: the last time asked for counts. */
    private async schedule(plan: MovePlan, startsAt: Date) {
        const [, move] = await dataAccess.client.$transaction([
            dataAccess.client.volumeMove.deleteMany({ where: { volumeId: plan.volumeId, phase: "SCHEDULED" } }),
            dataAccess.client.volumeMove.create({
                data: { ...plan, phase: "SCHEDULED", startsAt },
                select: { id: true },
            }),
        ]);
        this.changed(plan);
        return move;
    }

    /** Whatever refuses it when its time came, such as a deployment, may pass, so it is asked again for an hour. */
    private async startDue(now = new Date()) {
        const due = await dataAccess.client.volumeMove.findMany({
            where: { phase: "SCHEDULED", startsAt: { lte: now } },
            include: { copies: true },
        });
        await mapConcurrent(due, CONCURRENCY, async (move) => {
            const volume = await dataAccess.client.appVolume.findUnique({
                where: { id: move.volumeId },
                select: { app: { select: { project: { select: { organizationId: true } } } } },
            });
            try {
                if (!volume) throw new ServiceException("The Volume was deleted.");
                await this.start(volume.app.project.organizationId, move.volumeId, move.targetServerId);
            } catch (error) {
                if (!(error instanceof ServiceException))
                    return console.error("[VolumeMove] A move did not start at its time; it retries.", { error });
                if (volume && now.getTime() - (move.startsAt?.getTime() ?? 0) < SCHEDULE_GRACE_MS) return;
                await this.end(move, "FAILED", error.message);
            }
        });
    }

    /** Until the swap everything is still on the source, so its Apps keep running there, or start there again. */
    async cancel(organizationId: string, volumeId: string) {
        // The caller's right to the Volume.
        await this.groupOf(organizationId, volumeId);
        const move = await dataAccess.client.volumeMove.findFirst({
            where: {
                phase: { in: [...OPEN_MOVE, "SCHEDULED"] },
                OR: [{ volumeId }, { copies: { some: { volumeId } } }],
            },
            orderBy: [{ startsAt: { sort: "asc", nulls: "first" } }],
            include: { copies: true },
        });
        const cancelled = move && (await withSessionLock(moveLock(move.id), () => this.end(move, "CANCELLED", null)));
        if (!cancelled) throw new ServiceException("This Volume is not moving any more.");
    }

    async groupOf(organizationId: string, volumeId: string) {
        const volume = await dataAccess.client.appVolume.findFirst({
            where: { id: volumeId, sharedVolumeId: null, app: { project: { organizationId } } },
            select: {
                id: true,
                serverId: true,
                app: { select: { environmentId: true, environment: { select: { computeId: true } } } },
            },
        });
        if (!volume) throw new ServiceException("Volume not found.");
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { app: { environmentId: volume.app.environmentId } },
            select: {
                id: true,
                appId: true,
                sharedVolumeId: true,
                containerMountPath: true,
                serverId: true,
                state: true,
                movingSince: true,
                size: true,
                imageSize: true,
                handle: true,
            },
        });
        const group = moveGroup(volume.id, volumes);
        const ids = new Set(group.volumes.map(({ id }) => id));
        return { volume, group, groupVolumes: volumes.filter(({ id, serverId }) => ids.has(id) && serverId) };
    }

    neededBytes(volumes: { size: number; imageSize: number | null }[]) {
        return volumes.reduce((sum, volume) => sum + imageBytes(imageMegabytes(volume)), 0);
    }

    /** An image its Server has not reported yet counts as full. */
    private async needsOf(volumes: MovedVolume[], appIds: string[]): Promise<MoveNeeds> {
        const apps = await dataAccess.client.app.findMany({
            where: { id: { in: appIds } },
            select: { appType: true },
            distinct: ["appType"],
        });
        const allocated = await volumeService.allocatedOn(
            dataAccess.client,
            volumes.flatMap(({ serverId }) => (serverId ? [serverId] : [])),
        );
        return {
            appTypes: apps.map(({ appType }) => appType),
            imageBytes: this.neededBytes(volumes),
            writtenBytes: volumes.reduce(
                (sum, volume) => sum + (allocated.get(volume.handle) ?? imageBytes(imageMegabytes(volume))),
                0,
            ),
        };
    }

    async serversOf(computeId: string): Promise<MoveServer[]> {
        const rows = await dataAccess.client.computeNode.findMany({
            where: { computeId },
            select: serverSelect,
            orderBy: { name: "asc" },
        });
        const ids = rows.map(({ id }) => id);
        const [rooms, spares] = await Promise.all([
            volumeService.roomsOn(dataAccess.client, ids),
            volumeService.sparesOn(dataAccess.client, ids),
        ]);
        return rows.map((row) =>
            asServer(row, { roomBytes: rooms.get(row.id) ?? null, spareBytes: spares.get(row.id) ?? null }),
        );
    }

    /** One transaction that holds the Apps: a second move, a restore or a deploy started meanwhile is refused. */
    private async reserve({ live, ...plan }: MovePlan & { live: boolean }, volumes: MovedVolume[]) {
        const { appIds, sourceServerId } = plan;
        return appDeploymentService.inTransactionHolding(appIds, async (tx) => {
            const deploying = await tx.appDeployment.count({
                where: { appId: { in: appIds }, status: { in: ["PENDING", "BUILDING"] } },
            });
            if (deploying > 0)
                throw new ServiceException("An App of this Volume is deploying. Move it once the deployment ended.");
            const marked = await tx.appVolume.updateMany({
                where: {
                    id: { in: volumes.map(({ id }) => id) },
                    movingSince: null,
                    serverId: sourceServerId,
                    state: "READY",
                },
                // The copy is made at the Volume's full size, so a size it could not grow to no longer applies. While
                // it moves, the field says why the move waits (keepWait).
                data: { movingSince: new Date(), stateError: null },
            });
            if (marked.count !== volumes.length) throw new ServiceException("The Volume changed. Choose it again.");
            await tx.volumeMove.deleteMany({
                where: { phase: "SCHEDULED", volumeId: { in: volumes.map(({ id }) => id) } },
            });
            return tx.volumeMove.create({
                data: {
                    ...plan,
                    live,
                    phase: live ? "COPYING" : "STOPPING",
                    stoppedAt: live ? null : new Date(),
                    copies: {
                        create: volumes.map((volume) => ({
                            volumeId: volume.id,
                            sourceHandle: volume.handle,
                            targetHandle: randomUUID(),
                            sizeBytes: BigInt(imageBytes(imageMegabytes(volume))),
                        })),
                    },
                },
                select: { id: true },
            });
        });
    }

    /** Again after a restart changes nothing. */
    private async stopApps(appIds: string[]) {
        for (const appId of appIds) {
            const running = await dataAccess.client.replica.count({
                where: { appId, role: "APP", desiredState: "RUN" },
            });
            if (running > 0) await rolloutService.stopAll(appId);
        }
    }

    /** Leaves out a move another process holds: that one goes on with it. */
    async reconcileOpen(): Promise<void> {
        await this.startDue();
        await this.reconcileAll(
            { phase: { not: "SCHEDULED" }, OR: [{ phase: { in: OPEN_MOVE } }, { appsStartedAt: null }] },
            (id) => tryWithSessionLock(moveLock(id), () => this.reconcileNow(id)),
        );
    }

    /** An Agent reported containers of these Apps stopped. */
    async appsStopped(appIds: string[]): Promise<void> {
        await this.reconcileAll({ phase: "STOPPING", appIds: { hasSome: appIds } }, (id) => this.reconcile(id));
    }

    /** An ended move's Apps start once their Server's Agent is back; without a `serverId`, any Server's. */
    async serverConnected(serverId?: string): Promise<void> {
        const onServer = serverId ? { OR: [{ sourceServerId: serverId }, { targetServerId: serverId }] } : {};
        await this.reconcileAll(
            { phase: { notIn: [...OPEN_MOVE, "SCHEDULED"] }, appsStartedAt: null, ...onServer },
            (id) => this.reconcile(id),
        );
    }

    private async reconcileAll(where: Prisma.VolumeMoveWhereInput, reconcile: (id: string) => Promise<unknown>) {
        const moves = await dataAccess.client.volumeMove.findMany({ where, select: { id: true } });
        await mapConcurrent(moves, CONCURRENCY, ({ id }) =>
            reconcile(id).catch((error) =>
                console.error("[VolumeMove] Reconciling a move failed; it retries.", { moveId: id, error }),
            ),
        );
    }

    /** Waits for another process that holds it, which may have read the move before this report changed it. */
    async reconcile(moveId: string): Promise<void> {
        await withSessionLock(moveLock(moveId), () => this.reconcileNow(moveId));
    }

    private async reconcileNow(moveId: string) {
        const move = await dataAccess.client.volumeMove.findUnique({
            where: { id: moveId },
            include: { copies: true },
        });
        if (!move) return;
        const step = nextMoveStep(await this.facts(move));
        if (step.kind === "copy") {
            await this.startCopies(move, "COPYING");
            await this.pullImages(move);
        } else if (step.kind === "stop") await this.beginStopping(move);
        else if (step.kind === "await-stop") await this.stopApps(move.appIds);
        else if (step.kind === "finish") await this.startCopies(move, "FINISHING");
        else if (step.kind === "swap") await this.swap(move);
        else if (step.kind === "fail") await this.end(move, "FAILED", step.error);
        else if (step.kind === "start") await this.startApps(move);
    }

    private async facts(move: Move): Promise<MoveFacts> {
        const [held, servers, images, running] = await Promise.all([
            controlPlaneRestoreService.held(move.computeId),
            dataAccess.client.computeNode.findMany({
                where: { id: { in: [move.sourceServerId, move.targetServerId] } },
                select: { id: true, lostAt: true },
            }),
            dataAccess.client.task.findMany({
                where: { source: { in: move.appIds.map((appId) => imageSource(move.id, appId)) } },
                select: { finishedAt: true, error: true },
            }),
            move.phase === "STOPPING" ? rolloutService.runningContainers(move.appIds) : Promise.resolve(0),
        ]);
        const lost = (id: string) => {
            const server = servers.find((row) => row.id === id);
            return !server || server.lostAt !== null;
        };
        return {
            phase: move.phase as MovePhase,
            live: move.live,
            now: new Date(),
            since: move.phaseStartedAt,
            attempts: move.copyAttempts,
            held,
            sourceLost: lost(move.sourceServerId),
            targetLost: lost(move.targetServerId),
            running,
            copies: move.copies.map(({ sentDigest, receivedDigest, error }) => ({
                sent: sentDigest,
                received: receivedDigest,
                error,
            })),
            appsStarted: move.appsStartedAt !== null,
            images: images.map(({ finishedAt, error }) => ({ finished: finishedAt !== null, error })),
        };
    }

    /** On the target while the Apps still run, so the download adds nothing to their stop. */
    private async pullImages(move: Move) {
        const apps = await dataAccess.client.app.findMany({
            where: { id: { in: move.appIds }, desiredState: { not: "STOPPED" } },
            select: {
                id: true,
                deployments: {
                    where: { status: "APPLIED" },
                    orderBy: { createdAt: "desc" },
                    select: { id: true },
                    take: 1,
                },
            },
        });
        for (const { id: appId, deployments } of apps) {
            const [last] = deployments;
            if (!last) continue;
            await taskService
                .start({
                    appId,
                    deploymentId: last.id,
                    source: imageSource(move.id, appId),
                    command: "true",
                    timeoutSeconds: IMAGE_TIMEOUT_SECONDS,
                    serverId: move.targetServerId,
                })
                .catch((error: unknown) =>
                    console.warn("[VolumeMove] The target downloads an App's image only as it starts there.", {
                        moveId: move.id,
                        appId,
                        error,
                    }),
                );
        }
    }

    /** Copied but for what its Apps wrote since, which they stop for. */
    private async beginStopping(move: Move) {
        const { count } = await dataAccess.client.volumeMove.updateMany({
            where: { id: move.id, phase: "COPYING" },
            data: { phase: "STOPPING", phaseStartedAt: new Date(), stoppedAt: new Date() },
        });
        if (count !== 1) return;
        this.changed(move);
        await connectionPoolerService.holdQueries(move.appIds);
        await this.stopApps(move.appIds);
        await this.reconcileNow(move.id);
    }

    /** Each attempt has a token of its own, so a late result of an earlier one changes nothing. */
    private async startCopies(move: Move, phase: "COPYING" | "FINISHING") {
        const servers = await dataAccess.client.computeNode.findMany({
            where: { id: { in: [move.sourceServerId, move.targetServerId] } },
            select: { id: true, sealingPublicKey: true },
        });
        const keyOf = (id: string) => servers.find((server) => server.id === id)?.sealingPublicKey;
        const sourceKey = keyOf(move.sourceServerId);
        const targetKey = keyOf(move.targetServerId);
        if (!sourceKey || !targetKey) {
            await this.end(move, "FAILED", "A Server of the move is gone, so the Volume stays where it was.");
            return;
        }
        const seal = (key: string, token: Buffer) => AgeSealUtils.seal(key, token).toString("base64");
        await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.volumeMove.updateMany({
                where: { id: move.id, phase: move.phase, copyAttempts: move.copyAttempts },
                data: {
                    phase,
                    phaseStartedAt: new Date(),
                    ...(phase === "COPYING" ? { copyAttempts: { increment: 1 } } : {}),
                },
            });
            if (claimed.count !== 1) return;
            for (const copy of move.copies) {
                const token = Buffer.from(randomBytes(32).toString("base64url"));
                await tx.volumeMoveCopy.update({
                    where: { id: copy.id },
                    data: {
                        sealedForSource: seal(sourceKey, token),
                        sealedForTarget: seal(targetKey, token),
                        sentDigest: null,
                        receivedDigest: null,
                        error: null,
                    },
                });
            }
        });
        // The receiver first, so it listens by the time the sender reaches it; the sender keeps trying anyway.
        signalNodeWork(move.targetServerId);
        signalNodeWork(move.sourceServerId);
    }

    /** The restore points stay on the source, so they leave the Volume. */
    private async swap(move: Move) {
        const now = new Date();
        const swapped = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.volumeMove.updateMany({
                where: { id: move.id, phase: "FINISHING" },
                data: { phase: "MOVED", endedAt: now },
            });
            if (claimed.count !== 1) return false;
            for (const copy of move.copies) {
                await tx.appVolume.update({
                    where: { id: copy.volumeId },
                    data: {
                        serverId: move.targetServerId,
                        handle: copy.targetHandle,
                        movingSince: null,
                        state: "READY",
                        stateError: null,
                    },
                });
                await tx.volumeDeletion.create({
                    data: {
                        handle: copy.sourceHandle,
                        serverId: move.sourceServerId,
                        sizeBytes: copy.sizeBytes,
                        notBefore: new Date(now.getTime() + SOURCE_KEPT_MS),
                    },
                });
                // Snapshots stay on the source Server, so they no longer restore the Volume, nor Undo its upgrade.
                await tx.volumeSnapshot.updateMany({
                    where: {
                        volumeId: copy.volumeId,
                        serverId: move.sourceServerId,
                        kind: { in: ["RESTORE_POINT", "PRE_RESTORE", "PRE_UPGRADE"] },
                    },
                    data: { volumeId: null },
                });
            }
            await this.recordEvents(tx, move, "VOLUME_MOVED", "Its data moved to another Server; it starts there.");
            return true;
        });
        if (!swapped) return;
        this.changed(move);
        await this.reconcileNow(move.id);
    }

    /** Everything stays on the source, and what was copied is deleted on both Servers; false once it had ended. */
    private async end(move: Move, phase: "FAILED" | "CANCELLED", error: string | null) {
        const target = await dataAccess.client.computeNode.findUnique({
            where: { id: move.targetServerId },
            select: { id: true },
        });
        const now = new Date();
        const ended = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.volumeMove.updateMany({
                where: { id: move.id, phase: { in: [...OPEN_MOVE, "SCHEDULED"] } },
                data: { phase, error, endedAt: now },
            });
            if (claimed.count !== 1) return false;
            // Apps the move had not stopped yet keep running.
            await tx.volumeMove.updateMany({
                where: { id: move.id, stoppedAt: null },
                data: { appsStartedAt: now },
            });
            await tx.appVolume.updateMany({
                where: { id: { in: move.copies.map(({ volumeId }) => volumeId) } },
                data: { movingSince: null, stateError: null },
            });
            if (target)
                await tx.volumeDeletion.createMany({
                    data: move.copies.map(({ targetHandle, sizeBytes }) => ({
                        handle: targetHandle,
                        serverId: target.id,
                        sizeBytes,
                    })),
                    skipDuplicates: true,
                });
            if (move.live)
                await tx.volumeSnapshot.createMany({
                    data: move.copies.map(({ id, sourceHandle }) => ({
                        name: id,
                        handle: sourceHandle,
                        serverId: move.sourceServerId,
                        kind: "MOVE",
                        state: "DELETING",
                    })),
                    skipDuplicates: true,
                });
            await this.recordEvents(
                tx,
                move,
                phase === "FAILED" ? "VOLUME_MOVE_FAILED" : "VOLUME_MOVE_CANCELLED",
                error ? `It was not moved to another Server. ${error}` : "Its move to another Server was cancelled.",
            );
            return true;
        });
        if (!ended) return false;
        if (error) console.warn(`[VolumeMove] Move ${move.id} failed: ${error}`);
        this.changed(move);
        await this.reconcileNow(move.id);
        return true;
    }

    private async startApps(move: Move) {
        const serverId = move.phase === "MOVED" ? move.targetServerId : move.sourceServerId;
        if (!(await startAppsAgain(serverId, move.appIds, "VolumeMove", move.endedAt ?? move.createdAt))) return;
        await dataAccess.client.volumeMove.updateMany({
            where: { id: move.id, appsStartedAt: null },
            data: { appsStartedAt: new Date() },
        });
    }

    private async recordEvents(tx: Prisma.TransactionClient, move: Move, reason: string, message: string) {
        const at = new Date();
        await tx.appEvent.createMany({
            data: move.appIds.map((appId) => ({ appId, reason, message, at, serverId: move.sourceServerId })),
        });
    }

    private changed(move: Pick<Move, "sourceServerId" | "targetServerId" | "appIds">) {
        signalNodeWork(move.sourceServerId);
        signalNodeWork(move.targetServerId);
        for (const appId of move.appIds) liveChanges.publish({ topic: "app", id: appId });
    }
}

type MovePlan = Pick<Move, "computeId" | "volumeId" | "sourceServerId" | "targetServerId" | "appIds">;
type Move = Prisma.VolumeMoveGetPayload<{ include: { copies: true } }>;

const volumeMoveService = new VolumeMoveService();
export default volumeMoveService;
