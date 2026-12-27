import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { volumesCopyResultZodModel } from "@/shared/agent-protocol/v1/work";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { AgeSealUtils } from "../compute/age-seal.utils";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import appDeploymentService from "../deployments/app-deployment.service";
import { liveChanges } from "../utils/live-changes.utils";
import { tryWithSessionLock, withSessionLock } from "../utils/pg-lock.utils";
import controlPlaneRestoreService from "./control-plane-restore.service";
import rolloutService from "./rollout.service";
import { startAppsAgain } from "./start-apps-again.utils";
import volumeService from "./volume.service";
import { imageBytes, NO_ROOM } from "./volume.utils";
import {
    type GroupVolume,
    groupRefusal,
    type MoveFacts,
    type MoveNeeds,
    type MovePhase,
    type MoveTarget,
    meshIp,
    moveGroup,
    nextMoveStep,
    SOURCE_KEPT_MS,
    sourceRefusal,
    targetRefusal,
} from "./volume-move.utils";

const COPY_PORT = 9850;
const OPEN: MovePhase[] = ["STOPPING", "COPYING"];
const CONCURRENCY = 4;
/** What a move that waits for room waits to make. */
const IMAGE = "the Volume's copy";

export type CopyWork = {
    kind: "volumes.copy";
    source: string;
    payload: {
        volume: string;
        direction: "send" | "receive";
        peer: string;
        peerAddress: string;
        sealedToken: string;
        sizeBytes: number;
    };
};

const copySelect = {
    id: true,
    moveId: true,
    volumeId: true,
    receivedManifest: true,
    move: { select: { sourceServerId: true, targetServerId: true } },
    volume: { select: { appId: true, stateError: true } },
} as const;

type MovingVolume = Prisma.VolumeMoveCopyGetPayload<{ select: typeof copySelect }>;

const moveLock = (moveId: string) => `fastploy:volume-move:${moveId}`;
const receiveSource = (copyId: string) => `move-receive:${copyId}`;

const serverSelect = {
    id: true,
    name: true,
    status: true,
    roles: true,
    schedulable: true,
    lostAt: true,
    meshAddress: true,
    agentSessions: { where: { closedAt: null }, select: { capabilities: true }, take: 1 },
} as const;

type ServerRow = Prisma.ComputeNodeGetPayload<{ select: typeof serverSelect }>;

const asTarget = (
    { agentSessions: [session], ...server }: ServerRow,
    room: Pick<MoveTarget, "roomBytes" | "spareBytes">,
): MoveTarget => ({ ...server, capabilities: session?.capabilities ?? null, ...room });

type MovedVolume = GroupVolume & { size: number; imageSize: number | null; handle: string };

/** The larger size a deploy would grow it to counts. */
const imageMegabytes = (volume: { size: number; imageSize: number | null }) =>
    Math.max(volume.size, volume.imageSize ?? 0);

/**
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
        return {
            volumes: group.volumes.map(({ id, containerMountPath, appId }) => ({
                id,
                containerMountPath,
                appName: appNames.find((app) => app.id === appId)?.name ?? "",
            })),
            apps: appNames,
            serverName: servers.find(({ id }) => id === sourceServerId)?.name ?? null,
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

    async start(organizationId: string, volumeId: string, targetServerId: string) {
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
        const move = await this.reserve(computeId, source.id, target.id, group.appIds, groupVolumes);
        for (const appId of group.appIds) liveChanges.publish({ topic: "app", id: appId });
        await this.stopApps(group.appIds).catch((error: unknown) =>
            console.error("[VolumeMove] The Apps did not all stop yet; the move tries again.", { error }),
        );
        return move;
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

    async serversOf(computeId: string): Promise<MoveTarget[]> {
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
            asTarget(row, { roomBytes: rooms.get(row.id) ?? null, spareBytes: spares.get(row.id) ?? null }),
        );
    }

    /** One transaction that holds the Apps: a second move, a restore or a deploy started meanwhile is refused. */
    private async reserve(
        computeId: string,
        sourceServerId: string,
        targetServerId: string,
        appIds: string[],
        volumes: MovedVolume[],
    ) {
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
            return tx.volumeMove.create({
                data: {
                    computeId,
                    sourceServerId,
                    targetServerId,
                    appIds,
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

    /**
     * A target that holds back its images for its deletions (volume.service.ts `deletionsDue`) gets no receiver, and
     * the source no sender, which would give up on a receiver that never listens.
     */
    async workFor(serverId: string): Promise<CopyWork[]> {
        const found = await dataAccess.client.volumeMoveCopy.findMany({
            where: {
                error: null,
                move: { phase: "COPYING", OR: [{ sourceServerId: serverId }, { targetServerId: serverId }] },
            },
            orderBy: { targetHandle: "asc" },
            include: { move: copySelect.move, volume: copySelect.volume },
        });
        const held = await this.heldBack(found);
        const copies = found.filter(({ id }) => !held.has(id));
        if (copies.length === 0) return [];
        const ids = [...new Set(copies.flatMap(({ move }) => [move.sourceServerId, move.targetServerId]))];
        const servers = new Map(
            (
                await dataAccess.client.computeNode.findMany({
                    where: { id: { in: ids } },
                    select: { id: true, name: true, meshAddress: true },
                })
            ).map((server) => [server.id, server]),
        );
        return copies.flatMap((copy): CopyWork[] => {
            const source = servers.get(copy.move.sourceServerId);
            const target = servers.get(copy.move.targetServerId);
            if (!source?.meshAddress || !target?.meshAddress || !copy.sealedForSource || !copy.sealedForTarget)
                return [];
            const common = { sizeBytes: Number(copy.sizeBytes) };
            const receive: CopyWork = {
                kind: "volumes.copy",
                source: receiveSource(copy.id),
                payload: {
                    ...common,
                    volume: copy.targetHandle,
                    direction: "receive",
                    peer: source.name,
                    peerAddress: `${meshIp(source.meshAddress)}:${COPY_PORT}`,
                    sealedToken: copy.sealedForTarget,
                },
            };
            const send: CopyWork = {
                kind: "volumes.copy",
                source: `move-send:${copy.id}`,
                payload: {
                    ...common,
                    volume: copy.sourceHandle,
                    direction: "send",
                    peer: target.name,
                    peerAddress: `${meshIp(target.meshAddress)}:${COPY_PORT}`,
                    sealedToken: copy.sealedForSource,
                },
            };
            return [
                ...(target.id === serverId && !copy.receivedManifest ? [receive] : []),
                ...(source.id === serverId && !copy.sentManifest ? [send] : []),
            ];
        });
    }

    async recordCopy(
        serverId: string,
        work: { payload: unknown },
        outcome: { state: string; error: string | null; data?: unknown },
    ) {
        const { volume, direction } = work.payload as CopyWork["payload"];
        const receiving = direction === "receive";
        const copy = await dataAccess.client.volumeMoveCopy.findFirst({
            where: receiving
                ? { targetHandle: volume, move: { targetServerId: serverId, phase: "COPYING" } }
                : { sourceHandle: volume, move: { sourceServerId: serverId, phase: "COPYING" } },
            select: copySelect,
        });
        if (!copy) return;
        const result = volumesCopyResultZodModel.safeParse(outcome.data);
        const succeeded = outcome.state === "SUCCEEDED" && result.success;
        if (!succeeded && (await this.waitsForDeletions(serverId, copy, receiving, outcome.error))) return;
        const manifest = result.data?.manifestSha256 ?? null;
        await dataAccess.client.volumeMoveCopy.updateMany({
            where: { id: copy.id, error: null },
            data: succeeded
                ? receiving
                    ? { receivedManifest: manifest }
                    : { sentManifest: manifest }
                : { error: outcome.error || `The Server could not ${direction} the Volume.` },
        });
        if (!succeeded) console.warn(`[VolumeMove] ${direction} of ${volume} on ${serverId} failed: ${outcome.error}`);
        await this.reconcile(copy.moveId);
    }

    /** The copies whose target makes no image until its deletions are done. A received one has its image. */
    private async heldBack(copies: MovingVolume[]) {
        const unmade = copies.filter(({ receivedManifest }) => !receivedManifest);
        const held = new Set<string>();
        for (const [serverId, group] of Map.groupBy(unmade, ({ move }) => move.targetServerId)) {
            const waiting = group.map((copy) => ({
                wait: copy.volume.stateError,
                keep: (from: string | null, to: string | null) => this.keepWait(copy, to, from),
            }));
            if (await volumeService.holdsBack(serverId, IMAGE, waiting)) for (const { id } of group) held.add(id);
        }
        return held;
    }

    /**
     * Why it waits for its copy, unless it no longer says `from`. Once it waits no more both ends go out, whichever
     * Server's work found that first.
     */
    private async keepWait({ volumeId, volume, move }: MovingVolume, stateError: string | null, from?: string | null) {
        const { count } = await dataAccess.client.appVolume.updateMany({
            where: { id: volumeId, movingSince: { not: null }, stateError: from },
            data: { stateError },
        });
        if (count === 0) return;
        liveChanges.publish({ topic: "app", id: volume.appId });
        if (stateError !== null) return;
        signalNodeWork(move.targetServerId);
        signalNodeWork(move.sourceServerId);
    }

    /**
     * A receiver its target refused for room while it deletes images waits for them, the moving Volume saying so; its
     * sender, which gives up on a receiver that never listened, goes again with it. Once the image is received, its
     * sender's failures count again.
     */
    private async waitsForDeletions(serverId: string, copy: MovingVolume, receiving: boolean, error: string | null) {
        if (receiving)
            return volumeService.waitForDeletions(serverId, error, IMAGE, (wait) => this.keepWait(copy, wait));
        if (copy.receivedManifest) return false;
        const refusals = await dataAccess.client.agentWork.count({
            where: {
                serverId: copy.move.targetServerId,
                kind: "volumes.copy",
                source: { startsWith: receiveSource(copy.id) },
                state: "FAILED",
                error: { contains: NO_ROOM },
            },
        });
        return refusals > 0;
    }

    /** Leaves out a move another process holds: that one goes on with it. */
    async reconcileOpen(): Promise<void> {
        await this.reconcileAll({ OR: [{ phase: { in: OPEN } }, { appsStartedAt: null }] }, (id) =>
            tryWithSessionLock(moveLock(id), () => this.reconcileNow(id)),
        );
    }

    /** An Agent reported containers of these Apps stopped. */
    async appsStopped(appIds: string[]): Promise<void> {
        await this.reconcileAll({ phase: "STOPPING", appIds: { hasSome: appIds } }, (id) => this.reconcile(id));
    }

    /** An ended move's Apps start once their Server's Agent is back; without a `serverId`, any Server's. */
    async serverConnected(serverId?: string): Promise<void> {
        const onServer = serverId ? { OR: [{ sourceServerId: serverId }, { targetServerId: serverId }] } : {};
        await this.reconcileAll({ phase: { notIn: OPEN }, appsStartedAt: null, ...onServer }, (id) =>
            this.reconcile(id),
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
        if (step.kind === "stop") await this.stopApps(move.appIds);
        else if (step.kind === "copy") await this.startCopies(move);
        else if (step.kind === "swap") await this.swap(move);
        else if (step.kind === "fail") await this.fail(move, step.error);
        else if (step.kind === "start") await this.startApps(move);
    }

    private async facts(move: Move): Promise<MoveFacts> {
        const [held, servers, running] = await Promise.all([
            controlPlaneRestoreService.held(move.computeId),
            dataAccess.client.computeNode.findMany({
                where: { id: { in: [move.sourceServerId, move.targetServerId] } },
                select: { id: true, lostAt: true },
            }),
            move.phase === "STOPPING" ? rolloutService.runningContainers(move.appIds) : Promise.resolve(0),
        ]);
        const lost = (id: string) => {
            const server = servers.find((row) => row.id === id);
            return !server || server.lostAt !== null;
        };
        return {
            phase: move.phase as MovePhase,
            now: new Date(),
            since: move.copyStartedAt ?? move.createdAt,
            held,
            sourceLost: lost(move.sourceServerId),
            targetLost: lost(move.targetServerId),
            running,
            copies: move.copies.map(({ sentManifest, receivedManifest, error }) => ({
                sent: sentManifest,
                received: receivedManifest,
                error,
            })),
            appsStarted: move.appsStartedAt !== null,
        };
    }

    private async startCopies(move: Move) {
        const servers = await dataAccess.client.computeNode.findMany({
            where: { id: { in: [move.sourceServerId, move.targetServerId] } },
            select: { id: true, sealingPublicKey: true },
        });
        const keyOf = (id: string) => servers.find((server) => server.id === id)?.sealingPublicKey;
        const sourceKey = keyOf(move.sourceServerId);
        const targetKey = keyOf(move.targetServerId);
        if (!sourceKey || !targetKey) {
            await this.fail(move, "A Server of the move is gone, so the Volume stays where it was.");
            return;
        }
        const seal = (key: string, token: Buffer) => AgeSealUtils.seal(key, token).toString("base64");
        await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.volumeMove.updateMany({
                where: { id: move.id, phase: "STOPPING" },
                data: { phase: "COPYING", copyStartedAt: new Date() },
            });
            if (claimed.count !== 1) return;
            for (const copy of move.copies) {
                const token = Buffer.from(randomBytes(32).toString("base64url"));
                await tx.volumeMoveCopy.update({
                    where: { id: copy.id },
                    data: { sealedForSource: seal(sourceKey, token), sealedForTarget: seal(targetKey, token) },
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
                where: { id: move.id, phase: "COPYING" },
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
            await this.recordEvents(tx, move, "VOLUME_MOVED", "Its Volumes moved to another Server; it starts there.");
            return true;
        });
        if (!swapped) return;
        this.changed(move);
        await this.reconcileNow(move.id);
    }

    private async fail(move: Move, error: string) {
        const target = await dataAccess.client.computeNode.findUnique({
            where: { id: move.targetServerId },
            select: { id: true },
        });
        const failed = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.volumeMove.updateMany({
                where: { id: move.id, phase: { in: OPEN } },
                data: { phase: "FAILED", error, endedAt: new Date() },
            });
            if (claimed.count !== 1) return false;
            await tx.appVolume.updateMany({
                where: { id: { in: move.copies.map(({ volumeId }) => volumeId) } },
                data: { movingSince: null, stateError: null },
            });
            if (move.phase === "COPYING" && target)
                await tx.volumeDeletion.createMany({
                    data: move.copies.map(({ targetHandle, sizeBytes }) => ({
                        handle: targetHandle,
                        serverId: target.id,
                        sizeBytes,
                    })),
                    skipDuplicates: true,
                });
            await this.recordEvents(tx, move, "VOLUME_MOVE_FAILED", `Its Volumes were not moved. ${error}`);
            return true;
        });
        if (!failed) return;
        console.warn(`[VolumeMove] Move ${move.id} failed: ${error}`);
        this.changed(move);
        await this.reconcileNow(move.id);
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

    private changed(move: Move) {
        signalNodeWork(move.sourceServerId);
        signalNodeWork(move.targetServerId);
        for (const appId of move.appIds) liveChanges.publish({ topic: "app", id: appId });
    }
}

type Move = Prisma.VolumeMoveGetPayload<{ include: { copies: true } }>;

const volumeMoveService = new VolumeMoveService();
export default volumeMoveService;
