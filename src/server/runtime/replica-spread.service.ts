import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";
import placementService from "./placement.service";
import { isOverbooked, type Move, type PlacedReplica, type PlacementServer, rebalanceMove } from "./placement.utils";
import { makeRoom } from "./rollout.service";
import workloadDesiredService from "./workload-desired.service";

type Transaction = Prisma.TransactionClient;
type State = { servers: PlacementServer[]; replicas: PlacedReplica[] };

const MOVING = {
    id: true,
    appId: true,
    serverId: true,
    deploymentId: true,
    ready: true,
    createdAt: true,
    replacesId: true,
} satisfies Prisma.ReplicaSelect;
type Moving = Prisma.ReplicaGetPayload<{ select: typeof MOVING }>;

/**
 * A Compute has to be calm and lopsided this long before a Replica moves, again for each one: a Server that joined or
 * came back may go again, and what moved back and forth would cost more than an uneven spread.
 */
const CALM_MS = 5 * 60_000;
/** A Replica not ready on its new Server by then stays where it was. */
const READY_WITHIN_MS = 10 * 60_000;

/**
 * Spreads an App's Replicas over the Compute's Servers again (ADR 0034, decision 36) once a Server joined or came back,
 * or a drain or a loss left several on one: one Replica in the whole Compute at a time, its replacement serving before
 * it stops. Never while a Server is drained, updated or away, or an App rolls out, and never an App that keeps data.
 * What it remembers lives in the one worker that runs it; a new worker waits again.
 */
export class ReplicaSpreadService {
    private readonly lopsidedSince = new Map<string, number>();
    /** By App, the Deployment whose Replica did not become ready on another Server: it is not tried again. */
    private readonly stays = new Map<string, string | null>();

    async rebalanceAll(now = Date.now()) {
        const computeIds = await this.lopsidedComputes();
        for (const id of this.lopsidedSince.keys()) if (!computeIds.includes(id)) this.lopsidedSince.delete(id);
        for (const computeId of computeIds) {
            await this.rebalance(computeId, now).catch((error: unknown) =>
                console.error(`[Placement] The Replicas of Compute ${computeId} were not spread.`, error),
            );
        }
    }

    /** Those where an App has two Replicas on one Server, or a Replica is moving. */
    private async lopsidedComputes() {
        const running = { role: "APP", desiredState: "RUN" };
        const [crowded, moving] = await Promise.all([
            dataAccess.client.replica.groupBy({
                by: ["appId", "serverId"],
                where: running,
                having: { id: { _count: { gt: 1 } } },
            }),
            dataAccess.client.replica.findMany({
                where: { ...running, replacesId: { not: null } },
                select: { serverId: true },
            }),
        ]);
        const computes = await dataAccess.client.compute.findMany({
            where: {
                status: "READY",
                restoreHeldSince: null,
                nodes: { some: { id: { in: [...crowded, ...moving].map(({ serverId }) => serverId) } } },
            },
            select: { id: true },
        });
        return computes.map(({ id }) => id);
    }

    private async rebalance(computeId: string, now: number) {
        const touched = await placementService.withPlacement(computeId, async (tx, state) => {
            if (!(await calm(tx, computeId, state))) {
                this.lopsidedSince.delete(computeId);
                return [];
            }
            const moving = await tx.replica.findMany({
                where: { server: { computeId }, desiredState: "RUN", replacesId: { not: null } },
                select: MOVING,
            });
            if (moving.length > 0) {
                this.lopsidedSince.delete(computeId);
                const late = moving.filter(
                    ({ ready, createdAt }) => !ready && now - createdAt.getTime() >= READY_WITHIN_MS,
                );
                return this.callOff(tx, late, state);
            }
            const move = rebalanceMove(state.servers, await this.settled(tx, computeId, state.replicas));
            const since = this.lopsidedSince.get(computeId) ?? now;
            if (!move) this.lopsidedSince.delete(computeId);
            else this.lopsidedSince.set(computeId, since);
            if (!move || now - since < CALM_MS) return [];
            this.lopsidedSince.delete(computeId);
            return this.start(tx, move, state);
        });
        if (touched.length === 0) return;
        await workloadDesiredService.publish([...new Set(touched)]);
        liveChanges.publish({ topic: "compute", id: computeId });
    }

    /** An App with a Replica that isn't ready, or whose last move failed, keeps its Replicas where they are. */
    private async settled(tx: Transaction, computeId: string, replicas: PlacedReplica[]) {
        const rows = await tx.replica.findMany({
            where: { server: { computeId }, role: "APP", desiredState: { not: "STOP" } },
            select: { appId: true, deploymentId: true, ready: true },
        });
        const unsettled = new Set(
            rows
                .filter(({ appId, deploymentId, ready }) => !ready || this.stays.get(appId) === deploymentId)
                .map(({ appId }) => appId),
        );
        return replicas.map((replica) => (unsettled.has(replica.appId) ? { ...replica, movable: false } : replica));
    }

    private async start(tx: Transaction, move: Move, state: State) {
        const appId = state.replicas.find(({ id }) => id === move.replicaId)?.appId;
        const [from, to] = [move.from, move.to].map((id) => nameOf(id, state.servers));
        if (appId)
            await tellMove(tx, appId, move.replicaId, {
                serverId: move.from,
                message: `Moves from ${from} to ${to}, so the App's Replicas spread over the Compute's Servers. It serves until its replacement does.`,
            });
        return makeRoom(tx, { moves: [move], stops: [] }, state);
    }

    /** A move that made room for another App goes on: its Replica no longer fits where it was. */
    private async callOff(tx: Transaction, late: Moving[], { servers, replicas }: State) {
        const touched: string[] = [];
        for (const { id, appId, serverId, deploymentId, replacesId } of late) {
            const replaced = replicas.find((replica) => replica.id === replacesId);
            if (!replaced || isOverbooked(replaced.serverId, servers, replicas)) continue;
            this.stays.set(appId, deploymentId);
            await tx.replica.update({ where: { id }, data: { desiredState: "STOP" } });
            await tellMove(tx, appId, replaced.id, {
                serverId: replaced.serverId,
                message: `Stays on ${nameOf(replaced.serverId, servers)}: its replacement on ${nameOf(serverId, servers)} was not ready within 10 minutes.`,
            });
            touched.push(serverId);
        }
        return touched;
    }
}

const nameOf = (id: string, servers: PlacementServer[]) =>
    servers.find((server) => server.id === id)?.name ?? "another Server";

async function tellMove(
    tx: Transaction,
    appId: string,
    replicaId: string,
    event: { serverId: string; message: string },
) {
    await tx.appEvent.create({ data: { appId, replicaId, reason: "REBALANCED", at: new Date(), ...event } });
}

/** A Server being set up, or whose setup or removal failed, takes no Apps and disturbs nothing. */
async function calm(tx: Transaction, computeId: string, { servers }: State) {
    const steady = servers.every(
        ({ roles, status, connected, schedulable }) =>
            !roles.includes("general") ||
            (status === "ACTIVE" ? connected && schedulable : !["OFFLINE", "DECOMMISSIONING"].includes(status)),
    );
    if (!steady) return false;
    const [rollouts, draining, updates] = await Promise.all([
        tx.rollout.count({ where: { endedAt: null, app: { environment: { computeId } } } }),
        tx.replica.count({ where: { server: { computeId }, role: "APP", desiredState: "DRAIN" } }),
        tx.systemUpdateRun.count({ where: { computeId, state: "RUNNING" } }),
    ]);
    return rollouts + draining + updates === 0;
}

const replicaSpreadService = new ReplicaSpreadService();
export default replicaSpreadService;
