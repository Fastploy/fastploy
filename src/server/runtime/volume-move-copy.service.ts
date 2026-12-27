import type { Prisma } from "@prisma/client";
import { type VolumesCopy, volumesCopyResultZodModel } from "@/shared/agent-protocol/v1/work";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { liveChanges } from "../utils/live-changes.utils";
import volumeService from "./volume.service";
import { NO_ROOM } from "./volume.utils";
import { meshIp } from "./volume-move.utils";

const COPY_PORT = 9850;
/** What a move that waits for room waits to make. */
const IMAGE = "the Volume's copy";
/** The phases in which its Servers copy. */
const COPIES = ["COPYING", "FINISHING"];

export type CopyWork = { kind: "volumes.copy"; source: string; payload: VolumesCopy };

const copySelect = {
    id: true,
    moveId: true,
    volumeId: true,
    receivedDigest: true,
    move: { select: { sourceServerId: true, targetServerId: true, phase: true, live: true, copyAttempts: true } },
    volume: { select: { appId: true, stateError: true } },
} as const;

type MovingVolume = Prisma.VolumeMoveCopyGetPayload<{ select: typeof copySelect }>;

const receiveSource = (copyId: string) => `move-receive:${copyId}:`;

/** A copy that starts again is other work, or its Agents would answer it as the one they did. */
const stageOf = ({ phase, live, copyAttempts }: MovingVolume["move"]) =>
    phase === "COPYING"
        ? { stage: "live" as const, key: `live-${copyAttempts}` }
        : { stage: live ? ("final" as const) : ("whole" as const), key: "final" };

/** The work the two Servers of a move (`volume-move.service.ts`) copy its Volumes with. */
class VolumeMoveCopyService {
    /**
     * A target that holds back its images for its deletions (volume.service.ts `deletionsDue`) gets no receiver, and
     * the source no sender, which would give up on a receiver that never listens.
     */
    async workFor(serverId: string): Promise<CopyWork[]> {
        const found = await dataAccess.client.volumeMoveCopy.findMany({
            where: {
                error: null,
                move: { phase: { in: COPIES }, OR: [{ sourceServerId: serverId }, { targetServerId: serverId }] },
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
                    select: {
                        id: true,
                        name: true,
                        meshAddress: true,
                        agentSessions: { where: { closedAt: null }, select: { capabilities: true }, take: 1 },
                    },
                })
            ).map((server) => [server.id, server]),
        );
        return copies.flatMap((copy): CopyWork[] => {
            const source = servers.get(copy.move.sourceServerId);
            const target = servers.get(copy.move.targetServerId);
            if (!source?.meshAddress || !target?.meshAddress || !copy.sealedForSource || !copy.sealedForTarget)
                return [];
            const { stage, key } = stageOf(copy.move);
            const common = { copy: copy.id, stage, sizeBytes: Number(copy.sizeBytes) };
            const receive: CopyWork = {
                kind: "volumes.copy",
                source: `${receiveSource(copy.id)}${key}`,
                payload: {
                    ...common,
                    volume: copy.targetHandle,
                    direction: "receive",
                    peer: source.name,
                    peerAddress: `${meshIp(source.meshAddress)}:${COPY_PORT}`,
                    sealedToken: copy.sealedForTarget,
                    ...(target.agentSessions[0]?.capabilities.includes("volume.copyAppVolume")
                        ? { appVolume: copy.volumeId }
                        : {}),
                },
            };
            const send: CopyWork = {
                kind: "volumes.copy",
                source: `move-send:${copy.id}:${key}`,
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
                ...(target.id === serverId && !copy.receivedDigest ? [receive] : []),
                ...(source.id === serverId && !copy.sentDigest ? [send] : []),
            ];
        });
    }

    /**
     * The move whose copy ended, to go on with. A result counts only for the attempt whose token it had: one of a stage
     * the move left says nothing about the next.
     */
    async record(
        serverId: string,
        work: { payload: unknown },
        outcome: { state: string; error: string | null; data?: unknown },
    ): Promise<string | null> {
        const { volume, direction, sealedToken } = work.payload as VolumesCopy;
        const receiving = direction === "receive";
        const attempt = receiving ? { sealedForTarget: sealedToken } : { sealedForSource: sealedToken };
        const copy = await dataAccess.client.volumeMoveCopy.findFirst({
            where: {
                ...attempt,
                move: {
                    ...(receiving ? { targetServerId: serverId } : { sourceServerId: serverId }),
                    phase: { in: COPIES },
                },
            },
            select: copySelect,
        });
        if (!copy) return null;
        const result = volumesCopyResultZodModel.safeParse(outcome.data);
        const succeeded = outcome.state === "SUCCEEDED" && result.success;
        if (!succeeded && (await this.waitsForDeletions(serverId, copy, receiving, outcome.error))) return null;
        const digest = result.data?.sha256 ?? null;
        await dataAccess.client.volumeMoveCopy.updateMany({
            where: { id: copy.id, error: null, ...attempt },
            data: succeeded
                ? receiving
                    ? { receivedDigest: digest }
                    : { sentDigest: digest }
                : { error: outcome.error || `The Server could not ${direction} the Volume.` },
        });
        if (!succeeded)
            console.warn(`[VolumeMove] ${direction} of ${volume} on ${serverId} failed: ${outcome.error ?? ""}`);
        return copy.moveId;
    }

    /** The copies whose target makes no image until its deletions are done. The last of a live one has its image. */
    private async heldBack(copies: MovingVolume[]) {
        const unmade = copies.filter(({ receivedDigest, move }) => !receivedDigest && stageOf(move).stage !== "final");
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
        if (copy.receivedDigest) return false;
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
}

const volumeMoveCopyService = new VolumeMoveCopyService();
export default volumeMoveCopyService;
