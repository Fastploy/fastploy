import type { Prisma } from "@prisma/client";
import { LEAVING_SERVER_STATUSES } from "@/shared/model/compute-management.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { POOLER_CLAIM } from "../apps/connection-pooler.utils";
import { WAL_STREAM_CLAIM } from "../backups/postgres-wal-stream.utils";
import {
    claimOf,
    environmentPriority,
    type PlacedReplica,
    type PlacementServer,
    type ReplicaRequest,
    type Sealed,
    type Spread,
} from "./placement.utils";
import volumeService from "./volume.service";

type Transaction = Prisma.TransactionClient;

type PlacementState = { servers: PlacementServer[]; replicas: PlacedReplica[] };

const APP_SHAPE = {
    id: true,
    appType: true,
    availabilityMode: true,
    cpuReservation: true,
    cpuLimit: true,
    memoryReservation: true,
    memoryLimit: true,
    environment: { select: { type: true } },
    _count: { select: { appVolumes: true, publicPorts: { where: { keepClientAddress: true } } } },
} as const;
type AppShape = Prisma.AppGetPayload<{ select: typeof APP_SHAPE }>;

/** A volume App and a database keep their data where they run: they never move by themselves. */
const movable = (app: AppShape) => app.appType === "APP" && app._count.appVolumes === 0;

const priorityOf = (app: AppShape) => environmentPriority(app.environment.type);

class PlacementService {
    /**
     * The Replicas `work` writes commit with the lock's end, so two placements on one Compute never see the same free
     * capacity. Nothing here calls out of PostgreSQL.
     */
    async withPlacement<T>(computeId: string, work: (transaction: Transaction, state: PlacementState) => Promise<T>) {
        return dataAccess.client.$transaction(async (transaction) => {
            await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`fastploy:placement:${computeId}`}, 0))`;
            const [servers, replicas] = await Promise.all([
                this.servers(transaction, computeId),
                this.holding(transaction, computeId),
            ]);
            return work(transaction, { servers, replicas });
        });
    }

    async requestFor(
        transaction: Transaction,
        appId: string,
        state: PlacementState,
        deploymentId?: string | null,
    ): Promise<ReplicaRequest> {
        const app = await transaction.app.findUniqueOrThrow({ where: { id: appId }, select: APP_SHAPE });
        const volumes = await volumeService.placementOf(transaction, appId);
        const pinned = movable(app) ? undefined : state.replicas.find((replica) => replica.appId === appId)?.serverId;
        return {
            appId,
            claim: claimOf(app),
            spread: app.availabilityMode as Spread,
            priority: priorityOf(app),
            volumeServerId: volumes.serverId ?? pinned ?? null,
            newVolumeBytes: volumes.newBytes,
            entrance: app._count.publicPorts > 0,
            sealed: deploymentId ? (await sealedFor(transaction, [deploymentId])).get(deploymentId) : undefined,
        };
    }

    /** Such a port answers only on a Web traffic Server running one of the App's Replicas. */
    async assertKeptAddressPlaceable(transaction: Transaction, appId: string, computeId: string) {
        const servers = await transaction.computeNode.findMany({
            where: { computeId, status: { notIn: LEAVING_SERVER_STATUSES } },
            select: { id: true, name: true, roles: true },
        });
        // A Compute without a Server yet gets its first with both roles, by default.
        if (
            servers.length > 0 &&
            !servers.some(({ roles }) => roles.includes("general") && roles.includes("ingress"))
        ) {
            throw new ServiceException(
                "No Server of this Compute runs Apps and takes web traffic, so nothing would answer on a port that keeps the client's address. Give an Apps Server the Web traffic role on the Compute page, or don't keep the client's address.",
            );
        }
        const app = await transaction.app.findUniqueOrThrow({
            where: { id: appId },
            select: { name: true, ...APP_SHAPE, replicaRows: { select: { serverId: true } } },
        });
        if (movable(app)) return;
        const held = servers.find(
            ({ id, roles }) => !roles.includes("ingress") && app.replicaRows.some(({ serverId }) => serverId === id),
        );
        if (held) {
            throw new ServiceException(
                `${app.name} keeps its data on ${held.name}, which takes no web traffic, so nothing would answer on a port that keeps the client's address. Give ${held.name} the Web traffic role on the Compute page, or don't keep the client's address.`,
            );
        }
    }

    /** A Server declared lost counts as without a session until it is back. */
    private async servers(transaction: Transaction, computeId: string): Promise<PlacementServer[]> {
        const rows = await transaction.computeNode.findMany({
            where: { computeId },
            select: {
                id: true,
                name: true,
                roles: true,
                status: true,
                schedulable: true,
                cpuMillis: true,
                memoryBytes: true,
                lostAt: true,
                agentSessions: { where: { closedAt: null }, select: { capabilities: true }, take: 1 },
            },
        });
        const rooms = await volumeService.roomsOn(
            transaction,
            rows.map(({ id }) => id),
        );
        return rows.map(({ agentSessions: [session], memoryBytes, lostAt, ...server }) => ({
            ...server,
            connected: !!session && !lostAt,
            capabilities: session?.capabilities ?? [],
            memoryBytes: memoryBytes === null ? null : Number(memoryBytes),
            volumeRoomBytes: rooms.get(server.id) ?? null,
        }));
    }

    /** A database's connection pooler and WAL stream each hold their own small claim and stay beside the database. */
    private async holding(transaction: Transaction, computeId: string): Promise<PlacedReplica[]> {
        const rows = await transaction.replica.findMany({
            where: { server: { computeId }, desiredState: { not: "STOP" } },
            select: {
                id: true,
                appId: true,
                serverId: true,
                role: true,
                deploymentId: true,
                app: { select: APP_SHAPE },
            },
            orderBy: { id: "asc" },
        });
        const sealed = await sealedFor(transaction, [...new Set(rows.flatMap((row) => row.deploymentId ?? []))]);
        return rows.map(({ app, role, deploymentId, ...replica }) => ({
            ...replica,
            claim: role === "POOLER" ? POOLER_CLAIM : role === "BACKUP" ? WAL_STREAM_CLAIM : claimOf(app),
            priority: priorityOf(app),
            movable: movable(app),
            entrance: app._count.publicPorts > 0,
            sealed: deploymentId ? sealed.get(deploymentId) : undefined,
            spread: app.availabilityMode as Spread,
        }));
    }
}

async function sealedFor(transaction: Transaction, deploymentIds: string[]): Promise<Map<string, Sealed>> {
    const deployments = await transaction.appDeployment.findMany({
        where: { id: { in: deploymentIds } },
        select: { id: true, sealError: true, sealedArtifacts: { select: { serverId: true } } },
    });
    return new Map(
        deployments.map(({ id, sealError, sealedArtifacts }) => [
            id,
            { servers: new Set(sealedArtifacts.map(({ serverId }) => serverId)), error: sealError },
        ]),
    );
}

const placementService = new PlacementService();
export default placementService;
