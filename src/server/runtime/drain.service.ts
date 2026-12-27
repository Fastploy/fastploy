import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { WAL_STREAM_HANDOVER_MS } from "../backups/postgres-wal-stream.service";
import { outOfDns } from "../compute/entrance.utils";
import { liveChanges } from "../utils/live-changes.utils";
import controlPlaneRestoreService from "./control-plane-restore.service";
import cronJobPlacementService from "./cron-job-placement.service";
import { type DrainLeft, drained, drainFailure, drainWords, keptDataWords, volumeTarget } from "./drain.utils";
import placementService from "./placement.service";
import { type Leaving, type Move, relocations, type Stuck } from "./placement.utils";
import { makeRoom } from "./rollout.service";
import { progressedAt } from "./rollout-decide.utils";
import volumeMoveService from "./volume-move.service";
import { OPEN_MOVE } from "./volume-move.utils";
import workloadDesiredService from "./workload-desired.service";
import { newReplicaId } from "./workload-plan.utils";

type Transaction = Prisma.TransactionClient;

/** Counted from its start or the last progress of a Replica starting elsewhere, whose image may take hours to arrive. */
const DRAIN_TIMEOUT_MS = 10 * 60_000;
/** The stream of a database's continuous Backups on the Server it left. */
const UPLOADING = { role: "BACKUP", desiredState: "DRAIN" };
const NOT_UPLOADING = { NOT: UPLOADING };
const HELD =
    "Fastploy is catching up with this Compute's Servers after a restore of its database; Apps move once they all reported.";

type DrainProgress = { done: true } | { done: false; waiting: string; failed?: string };

const LEAVING_FACTS = {
    id: true,
    roles: true,
    status: true,
    entranceAddress: true,
    entranceLeftAt: true,
    drainingSince: true,
} satisfies Prisma.ComputeNodeSelect;
type LeavingFacts = Prisma.ComputeNodeGetPayload<{ select: typeof LEAVING_FACTS }>;

/**
 * Apps keeping the client's address leave a Server without the Web traffic role only once resolvers forgot it, so its
 * proxy drained first.
 */
export function leavingOf(servers: readonly LeavingFacts[], now: Date): Leaving {
    const ids = (keep: (server: LeavingFacts) => boolean) => new Set(servers.filter(keep).map(({ id }) => id));
    return {
        all: ids(
            ({ roles, status, drainingSince }) =>
                !roles.includes("general") || status === "DECOMMISSIONING" || drainingSince !== null,
        ),
        entrance: ids((server) => !server.roles.includes("ingress") && outOfDns(server, now)),
    };
}

/** Unlike a database's pooler or its Backups' stream, which can outlive its move by minutes. */
const holdsData = (serverId: string) => ({ serverId, role: "APP" });

/** What a Server stops running: Apps, databases, or only those keeping the client's address. */
type Leaves = { apps: boolean; databases: boolean; entranceOnly?: boolean };

/** Their Replicas never move by themselves. */
async function pinnedApps(serverId: string, { apps: ofApps, databases, entranceOnly }: Leaves) {
    const apps = await dataAccess.client.app.findMany({
        where: {
            replicaRows: { some: holdsData(serverId) },
            OR: [
                ...(databases ? [{ appType: { not: "APP" } }] : []),
                ...(ofApps ? [{ appType: "APP", appVolumes: { some: {} } }] : []),
            ],
            ...(entranceOnly ? { publicPorts: { some: { keepClientAddress: true } } } : {}),
        },
        select: { name: true },
        orderBy: { name: "asc" },
    });
    return apps.map(({ name }) => name);
}

type Handled = { replicaId: string; appId: string; serverId: string };
export type LostReplicas = {
    replaced: (Handled & { replacementId: string; to: string })[];
    stopped: Handled[];
    stuck: (Stuck & { serverId: string })[];
};

const ROW = {
    id: true,
    appId: true,
    serverId: true,
    environmentId: true,
    desiredState: true,
    deploymentId: true,
    rolloutId: true,
    replacesId: true,
} satisfies Prisma.ReplicaSelect;

async function startReplacements(
    tx: Transaction,
    moves: readonly Move[],
    rows: ReadonlyMap<
        string,
        { appId: string; environmentId: string; deploymentId: string | null; rolloutId: string | null }
    >,
) {
    const started: LostReplicas["replaced"] = [];
    for (const move of moves) {
        const row = rows.get(move.replicaId);
        if (!row) continue;
        const { appId, environmentId, deploymentId, rolloutId } = row;
        const replacementId = newReplicaId();
        await tx.replica.create({
            data: { id: replacementId, appId, environmentId, deploymentId, rolloutId, serverId: move.to },
        });
        started.push({ replicaId: move.replicaId, appId, serverId: move.from, replacementId, to: move.to });
    }
    return started;
}

/**
 * Each Replica's replacement starts on another Server first, and the Replica stops once that one is available, so an
 * App keeps serving throughout.
 */
const keptOn = (serverId: string) => ({
    OR: [{ serverId, sharedVolumeId: null }, { sharedVolume: { serverId } }],
});

class DrainService {
    async assertMovable(serverId: string, serverName: string, leaves: Leaves) {
        const pinned = await pinnedApps(serverId, leaves);
        if (pinned.length === 0) return;
        const verb = pinned.length === 1 ? "keeps its" : "keep their";
        throw new ServiceException(
            `${pinned.join(", ")} ${verb} data on ${serverName}. Move ${pinned.length === 1 ? "it" : "them"} to another Server first.`,
        );
    }

    async relocateAll(now = new Date()): Promise<void> {
        const computes = await dataAccess.client.computeNode.findMany({
            where: {
                replicas: { some: { desiredState: "RUN" } },
                OR: [
                    { NOT: { roles: { has: "general" } } },
                    { NOT: { roles: { has: "ingress" } } },
                    { status: "DECOMMISSIONING" },
                    { drainingSince: { not: null } },
                ],
            },
            select: { computeId: true },
            distinct: ["computeId"],
        });
        for (const { computeId } of computes) {
            await this.relocate(computeId, now).catch((error: unknown) =>
                console.error(`[Drain] Replicas of Compute ${computeId} were not moved.`, error),
            );
        }
    }

    /** Nothing moves while the Compute is held after a restore of the control plane. */
    async relocate(computeId: string, now = new Date()): Promise<(Stuck & { serverId: string })[]> {
        const servers = await dataAccess.client.computeNode.findMany({ where: { computeId }, select: LEAVING_FACTS });
        const leaving = leavingOf(servers, now);
        if (leaving.all.size === 0 && leaving.entrance.size === 0) return [];
        if (await controlPlaneRestoreService.held(computeId)) return [];
        const { touched, stuck } = await placementService.withPlacement(computeId, async (tx, state) => {
            const ids = state.replicas.map(({ id }) => id);
            const busy = await tx.replica.findMany({
                where: { OR: [{ replacesId: { not: null } }, { id: { in: ids }, desiredState: { not: "RUN" } }] },
                select: { id: true, replacesId: true, desiredState: true },
            });
            const skip = new Set(
                busy.flatMap(({ id, replacesId, desiredState }) => [
                    ...(replacesId ? [replacesId] : []),
                    ...(desiredState === "RUN" ? [] : [id]),
                ]),
            );
            const plan = relocations(state.replicas, leaving, state.servers, skip);
            const serverOf = new Map(state.replicas.map(({ id, serverId }) => [id, serverId]));
            return {
                touched: await makeRoom(
                    tx,
                    { moves: [...plan.room.moves, ...plan.moves], stops: plan.room.stops },
                    state,
                ),
                stuck: plan.stuck.map((entry) => ({ ...entry, serverId: serverOf.get(entry.replicaId) ?? "" })),
            };
        });
        if (touched.length > 0) await workloadDesiredService.publish([...new Set(touched)]);
        return stuck;
    }

    /**
     * Unlike a drain, nothing waits for the lost Server: each stateless Replica is stopped there at once and replaced
     * in the same transaction. A volume App or a database keeps its data on the lost Server and stays.
     */
    async replaceLost(computeId: string, lost: ReadonlySet<string>): Promise<LostReplicas> {
        const result = await placementService.withPlacement(computeId, async (tx, state) => {
            const onLost = await tx.replica.findMany({
                where: { id: { in: state.replicas.map(({ id }) => id) }, serverId: { in: [...lost] } },
                select: ROW,
            });
            if (onLost.length === 0) return { replaced: [], stopped: [], stuck: [], touched: [] };
            const [replacing, open] = await Promise.all([
                tx.replica.findMany({
                    where: { replacesId: { in: onLost.map(({ id }) => id) } },
                    select: { replacesId: true },
                }),
                tx.rollout.findMany({
                    where: { appId: { in: onLost.map(({ appId }) => appId) }, endedAt: null },
                    select: { appId: true },
                }),
            ]);
            const replaced = new Set(replacing.flatMap(({ replacesId }) => replacesId ?? []));
            const rolling = new Set(open.map(({ appId }) => appId));
            const stopOnly = onLost.filter(
                (row) =>
                    row.desiredState !== "RUN" || !!row.replacesId || replaced.has(row.id) || rolling.has(row.appId),
            );
            const skip = new Set(stopOnly.map(({ id }) => id));
            const plan = relocations(state.replicas, { all: lost, entrance: new Set() }, state.servers, skip);
            const byId = new Map(onLost.map((row) => [row.id, row]));
            const started = await startReplacements(tx, plan.moves, byId);
            const madeRoom = await makeRoom(tx, plan.room, state);
            const stopped = [...stopOnly.map(({ id }) => id), ...plan.moves.map(({ replicaId }) => replicaId)];
            await tx.replica.updateMany({
                where: { id: { in: stopped } },
                data: { desiredState: "STOP", phase: "LOST", ready: false, readySince: null, servedSince: null },
            });
            return {
                replaced: started,
                stopped: stopOnly.map(({ id, appId, serverId }) => ({ replicaId: id, appId, serverId })),
                stuck: plan.stuck.map((entry) => ({ ...entry, serverId: byId.get(entry.replicaId)?.serverId ?? "" })),
                touched: [
                    ...madeRoom,
                    ...plan.moves.flatMap(({ from, to }) => [from, to]),
                    ...stopOnly.map((row) => row.serverId),
                ],
            };
        });
        if (result.touched.length > 0) await workloadDesiredService.publish([...new Set(result.touched)]);
        return result;
    }

    /** Again on a drained Server changes nothing. */
    async start(computeId: string, serverId: string) {
        await dataAccess.client.computeNode.updateMany({
            where: { id: serverId, drainingSince: null },
            data: { drainingSince: new Date(), schedulable: false },
        });
        liveChanges.publish({ topic: "compute", id: computeId });
    }

    /** What moved stays where it went. */
    async stop(computeId: string, serverId: string) {
        await dataAccess.client.computeNode.updateMany({
            where: { id: serverId },
            data: { drainingSince: null, drainWaitingFor: null, schedulable: true },
        });
        liveChanges.publish({ topic: "compute", id: computeId });
    }

    /**
     * Each stateless Replica stops here only once its replacement is available and every entrance routes to it; each
     * Cron job moves by the ownership change that never runs it twice.
     */
    async progress(computeId: string, serverId: string, { moveVolumes }: { moveVolumes: boolean }) {
        const server = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { drainingSince: true },
        });
        const since = server.drainingSince ?? new Date();
        const progress = await this.pass(computeId, serverId, since, moveVolumes);
        await dataAccess.client.computeNode.updateMany({
            where: { id: serverId, drainingSince: { not: null } },
            data: { drainWaitingFor: progress.done ? null : progress.waiting },
        });
        liveChanges.publish({ topic: "compute", id: computeId });
        return progress;
    }

    private async pass(computeId: string, serverId: string, since: Date, moveVolumes: boolean): Promise<DrainProgress> {
        if (await controlPlaneRestoreService.held(computeId)) return { done: false, waiting: HELD };
        const stuck = (await this.relocate(computeId)).filter((entry) => entry.serverId === serverId && !entry.pinned);
        await cronJobPlacementService.reconcile(computeId);
        const volumes = moveVolumes ? await this.moveVolumes(serverId, since) : { moving: 0 };
        if (volumes.failed) return { done: false, waiting: volumes.failed, failed: volumes.failed };
        const left = await this.left(serverId, moveVolumes, stuck, volumes);
        if (drained(left)) return { done: true };
        const onItsWay = left.volumesMoving > 0 || left.uploading.length > 0;
        const overdue = !onItsWay && Date.now() - (await this.progressedAt(serverId, since)) >= DRAIN_TIMEOUT_MS;
        return { done: false, waiting: drainWords(left), ...(overdue ? { failed: drainFailure(left) } : {}) };
    }

    private async progressedAt(serverId: string, since: Date) {
        const here = await dataAccess.client.replica.findMany({ where: { serverId }, select: { id: true } });
        const starting = await dataAccess.client.replica.findMany({
            where: { replacesId: { in: here.map(({ id }) => id) }, desiredState: "RUN" },
            select: {
                phase: true,
                message: true,
                restarts: true,
                startedAt: true,
                lastExitAt: true,
                createdAt: true,
                server: {
                    select: {
                        id: true,
                        name: true,
                        eventCursor: { select: { heartbeatAt: true, runtimeHealthy: true } },
                    },
                },
            },
        });
        const now = new Date();
        const progress = starting.map(({ server: { eventCursor, ...server }, ...replica }) =>
            progressedAt(replica, eventCursor ? { ...server, ...eventCursor } : undefined, now),
        );
        return Math.max(since.getTime(), ...progress);
    }

    private async left(
        serverId: string,
        moveVolumes: boolean,
        stuck: Stuck[],
        volumes: { moving: number; refusal?: string },
    ): Promise<DrainLeft> {
        const stateless = { role: "APP", app: { appType: "APP", appVolumes: { none: {} } } } as const;
        const [replicas, volumesLeft, cronJobs, streams] = await Promise.all([
            dataAccess.client.replica.findMany({
                where: { serverId, desiredState: { not: "STOP" }, ...(moveVolumes ? NOT_UPLOADING : stateless) },
                select: {
                    appId: true,
                    app: {
                        select: { name: true, appVolumes: { where: keptOn(serverId), select: { id: true }, take: 1 } },
                    },
                },
            }),
            moveVolumes ? dataAccess.client.appVolume.count({ where: { serverId, sharedVolumeId: null } }) : 0,
            dataAccess.client.workloadOwnership.count({ where: { serverId, workload: { startsWith: "cron:" } } }),
            moveVolumes
                ? dataAccess.client.replica.findMany({
                      where: { serverId, ...UPLOADING },
                      select: { drainingAt: true, app: { select: { name: true } } },
                  })
                : [],
        ]);
        const nameOf = new Map(replicas.map(({ appId, app }) => [appId, app.name]));
        const keeping = replicas.filter(({ app }) => app.appVolumes.length > 0).map(({ app }) => app.name);
        return {
            apps: [...new Set(nameOf.values())].sort(),
            keepingData: [...new Set(keeping)].sort(),
            stuck: stuck.flatMap(({ appId, detail }) => {
                const app = nameOf.get(appId);
                return app ? [{ app, detail }] : [];
            }),
            volumes: volumesLeft,
            volumesMoving: volumes.moving,
            volumeRefusal: volumes.refusal,
            cronJobs,
            uploading: streams.map(({ app, drainingAt }) => ({
                app: app.name,
                until: new Date((drainingAt ?? new Date()).getTime() + WAL_STREAM_HANDOVER_MS),
            })),
        };
    }

    /** A failed move stops the drain: the Volumes stay, and their Apps start here again. */
    private async moveVolumes(serverId: string, since: Date) {
        const [failed, moving, next] = await Promise.all([
            dataAccess.client.volumeMove.findFirst({
                where: { sourceServerId: serverId, phase: { in: ["FAILED", "CANCELLED"] }, createdAt: { gte: since } },
                select: { error: true, appIds: true },
            }),
            dataAccess.client.volumeMove.count({
                where: {
                    sourceServerId: serverId,
                    phase: { not: "SCHEDULED" },
                    OR: [{ phase: { in: OPEN_MOVE } }, { appsStartedAt: null }],
                },
            }),
            dataAccess.client.appVolume.findFirst({
                where: { serverId, sharedVolumeId: null, movingSince: null },
                orderBy: { id: "asc" },
                select: { id: true, app: { select: { name: true, project: { select: { organizationId: true } } } } },
            }),
        ]);
        if (failed)
            return {
                moving,
                failed: `${await appList(failed.appIds)} did not move: ${failed.error ?? "the move was cancelled."}`.trim(),
            };
        if (!next) return { moving };
        const organizationId = next.app.project.organizationId;
        const options = await volumeMoveService.optionsFor(organizationId, next.id);
        const kept = (reason: string) =>
            keptDataWords(
                options.apps.map(({ name }) => name),
                options.serverName ?? "this Server",
                reason,
            );
        const target = volumeTarget(options);
        if ("refusal" in target) return { moving, refusal: kept(target.refusal) };
        try {
            await volumeMoveService.start(organizationId, next.id, target.serverId);
            return { moving: moving + 1 };
        } catch (error) {
            // Refused for now, as while one of its Apps deploys or restores: the next pass tries again.
            if (!(error instanceof ServiceException)) throw error;
            return { moving, refusal: kept(error.message) };
        }
    }

    /** A database without a Volume cannot move. */
    async assertRemovable(organizationId: string, serverId: string, serverName: string) {
        const pinned = await dataAccess.client.app.findMany({
            where: { replicaRows: { some: holdsData(serverId) }, appType: { not: "APP" }, appVolumes: { none: {} } },
            select: { name: true },
            orderBy: { name: "asc" },
        });
        if (pinned.length > 0) {
            const names = pinned.map(({ name }) => name).join(", ");
            const [verb, pronoun] = pinned.length === 1 ? ["keeps its", "it"] : ["keep their", "they"];
            throw new ServiceException(
                `${names} ${verb} data on ${serverName}, so ${pronoun} can't move to another Server.`,
            );
        }
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { serverId, sharedVolumeId: null, movingSince: null },
            select: { id: true },
            orderBy: { id: "asc" },
        });
        const checked = new Set<string>();
        for (const { id } of volumes) {
            if (checked.has(id)) continue;
            const options = await volumeMoveService.optionsFor(organizationId, id);
            for (const volume of options.volumes) checked.add(volume.id);
            const target = volumeTarget(options);
            if ("refusal" in target)
                throw new ServiceException(
                    keptDataWords(
                        options.apps.map(({ name }) => name),
                        serverName,
                        target.refusal,
                    ),
                );
        }
    }
}

async function appList(appIds: string[]) {
    const apps = await dataAccess.client.app.findMany({
        where: { id: { in: appIds } },
        select: { name: true },
        orderBy: { name: "asc" },
    });
    const names = apps.map(({ name }) => name);
    return names.length === 0 ? "The Apps" : names.join(", ");
}

const drainService = new DrainService();
export default drainService;
