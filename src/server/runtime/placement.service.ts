import type { Prisma } from "@prisma/client";
import { LEAVING_SERVER_STATUSES } from "@/shared/model/compute-management.model";
import type { DatabaseSize } from "@/shared/model/database-size.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { POOLER_CLAIM } from "../apps/connection-pooler.utils";
import { WAL_STREAM_CLAIM } from "../backups/postgres-wal-stream.utils";
import { liveChanges } from "../utils/live-changes.utils";
import {
    claimOf,
    databaseServerChoices,
    environmentPriority,
    type PlacedReplica,
    type PlacementServer,
    type ReplicaRequest,
    type Sealed,
    type Spread,
    withoutRoom,
} from "./placement.utils";
import volumeService from "./volume.service";
import { imageBytes } from "./volume.utils";

type Transaction = Prisma.TransactionClient;

type PlacementState = { servers: PlacementServer[]; replicas: PlacedReplica[] };

const APP_SHAPE = {
    id: true,
    appType: true,
    chosenServerId: true,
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

    /** The Server whose loss would leave the most Apps without room; null when each one's Apps fit on the others. */
    async shortestRoom(computeId: string): Promise<{ server: string; apps: string[] } | null> {
        const [servers, replicas] = await Promise.all([
            this.servers(dataAccess.client, computeId),
            this.holding(dataAccess.client, computeId),
        ]);
        const [worst] = servers
            .map(({ id, name }) => ({ name, appIds: withoutRoom(id, servers, replicas) }))
            .sort((a, b) => b.appIds.length - a.appIds.length || a.name.localeCompare(b.name));
        if (!worst?.appIds.length) return null;
        const apps = await dataAccess.client.app.findMany({
            where: { id: { in: worst.appIds } },
            select: { name: true },
            orderBy: { name: "asc" },
        });
        return { server: worst.name, apps: apps.map(({ name }) => name) };
    }

    async requestFor(
        transaction: Transaction,
        appId: string,
        state: PlacementState,
        deploymentId?: string | null,
    ): Promise<ReplicaRequest> {
        const app = await transaction.app.findUniqueOrThrow({ where: { id: appId }, select: APP_SHAPE });
        const volumes = await volumeService.placementOf(transaction, appId);
        const own = state.replicas.filter((replica) => replica.appId === appId);
        const pinned = movable(app) ? undefined : own[0]?.serverId;
        return {
            appId,
            claim: claimOf(app),
            memoryUsedBytes: own[0]?.memoryUsedBytes,
            running: own.length > 0,
            spread: app.availabilityMode as Spread,
            priority: priorityOf(app),
            volumeServerId: volumes.serverId ?? pinned ?? null,
            newVolumeBytes: volumes.newBytes,
            database: app.appType !== "APP",
            chosenServerId: app.chosenServerId,
            entrance: app._count.publicPorts > 0,
            sealed: deploymentId ? (await sealedFor(transaction, [deploymentId])).get(deploymentId) : undefined,
        };
    }

    /** Where a new database of this size can go now. A later deploy checks again, as others may take the room. */
    async databaseServers(computeId: string, size: DatabaseSize) {
        const request: ReplicaRequest = {
            appId: "",
            claim: claimOf({ ...size, cpuLimit: null, memoryLimit: null }),
            spread: "STANDARD",
            priority: "PRODUCTION",
            newVolumeBytes: imageBytes(size.volumeSize),
        };
        return this.withPlacement(computeId, async (_tx, { servers, replicas }) =>
            databaseServerChoices(request, servers, replicas),
        );
    }

    /** The Server a database is on, or those it can choose from until its Volume is made on one. */
    async databaseServerOf(appId: string) {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: {
                appType: true,
                cpuReservation: true,
                memoryReservation: true,
                chosenServerId: true,
                environment: { select: { computeId: true } },
                appVolumes: {
                    where: { sharedVolumeId: null },
                    orderBy: { createdAt: "asc" },
                    select: {
                        id: true,
                        size: true,
                        state: true,
                        movingSince: true,
                        server: { select: { id: true, name: true } },
                    },
                },
            },
        });
        if (app.appType === "APP") throw new ServiceException("Only a database has one Server of its own.");
        const { chosenServerId, cpuReservation, memoryReservation } = app;
        const placed = app.appVolumes.find(({ state }) => state !== "PENDING");
        if (placed)
            return {
                server: placed.server,
                volumeId: placed.id,
                moving: placed.movingSince !== null,
                chosenServerId,
                choices: null,
            };
        const volumeSize = app.appVolumes.reduce((sum, { size }) => sum + size, 0);
        const choices = await this.databaseServers(app.environment.computeId, {
            cpuReservation,
            memoryReservation,
            volumeSize,
        });
        return { server: null, volumeId: null, moving: false, chosenServerId, choices };
    }

    async databaseServerNamed(environmentId: string, name: string) {
        const server = await dataAccess.client.computeNode.findFirst({
            where: {
                name,
                compute: { environments: { some: { id: environmentId } } },
                status: { notIn: LEAVING_SERVER_STATUSES },
            },
            select: { id: true },
        });
        if (!server) throw new ServiceException(`This Environment's Compute has no Server named ${name}.`);
        return server.id;
    }

    /** Refuses a Server that is not one of the Compute's for databases. Null is Automatic. */
    async assertDatabaseServer(transaction: Transaction, environmentId: string, serverId: string) {
        const server = await transaction.computeNode.findFirst({
            where: {
                id: serverId,
                compute: { environments: { some: { id: environmentId } } },
                status: { notIn: LEAVING_SERVER_STATUSES },
            },
            select: { name: true, roles: true },
        });
        if (!server) throw new ServiceException("Choose a Server of this Environment's Compute.");
        if (!server.roles.includes("database"))
            throw new ServiceException(`${server.name} runs no databases. Give it the Databases role first.`);
    }

    /** Until its Volume is made on a Server; from then on a database changes Servers by moving. */
    async chooseDatabaseServer(appId: string, serverId: string | null) {
        await dataAccess.client.$transaction(async (tx) => {
            const app = await tx.app.findUniqueOrThrow({
                where: { id: appId },
                select: { appType: true, environmentId: true },
            });
            if (app.appType === "APP") throw new ServiceException("Fastploy chooses the Servers of an App by itself.");
            const placed = await volumeService.placementOf(tx, appId);
            if (placed.serverId !== null)
                throw new ServiceException("This database is on a Server already. Move it to change its Server.");
            if (serverId) await this.assertDatabaseServer(tx, app.environmentId, serverId);
            await tx.app.update({ where: { id: appId }, data: { chosenServerId: serverId } });
        });
        liveChanges.publish({ topic: "app", id: appId });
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
        const ids = rows.map(({ id }) => id);
        const [rooms, spares] = await Promise.all([
            volumeService.roomsOn(transaction, ids),
            volumeService.sparesOn(transaction, ids),
        ]);
        return rows.map(({ agentSessions: [session], memoryBytes, lostAt, ...server }) => ({
            ...server,
            connected: !!session && !lostAt,
            capabilities: session?.capabilities ?? [],
            memoryBytes: memoryBytes === null ? null : Number(memoryBytes),
            volumeRoomBytes: newVolumeRoom(rooms.get(server.id), spares.get(server.id)),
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
        const [sealed, memoryUsed] = await Promise.all([
            sealedFor(transaction, [...new Set(rows.flatMap((row) => row.deploymentId ?? []))]),
            memoryUsedBy(transaction, [...new Set(rows.map(({ appId }) => appId))]),
        ]);
        return rows.map(({ app, role, deploymentId, ...replica }) => ({
            ...replica,
            claim: role === "POOLER" ? POOLER_CLAIM : role === "BACKUP" ? WAL_STREAM_CLAIM : claimOf(app),
            memoryUsedBytes: role === "APP" ? memoryUsed.get(app.id) : undefined,
            priority: priorityOf(app),
            movable: movable(app),
            database: app.appType !== "APP",
            entrance: app._count.publicPorts > 0,
            sealed: deploymentId ? sealed.get(deploymentId) : undefined,
            spread: app.availabilityMode as Spread,
        }));
    }
}

/** No new Volume goes to a Server low on disk, however much of it is still unpromised. */
const newVolumeRoom = (room: number | null = null, spare: number | null = null) =>
    room === null || spare === null ? null : Math.min(room, spare);

/** Long enough that a quiet minute does not make room for one more App, short enough to follow a new version. */
const MEMORY_WINDOW_MS = 15 * 60_000;

/** What each Replica of these Apps used lately. The sampler counts an App's Replicas together, its pooler with them. */
async function memoryUsedBy(transaction: Transaction, appIds: string[]): Promise<Map<string, number>> {
    const samples = await transaction.appMetric.groupBy({
        by: ["appId"],
        where: { appId: { in: appIds }, resolution: "MINUTE", at: { gte: new Date(Date.now() - MEMORY_WINDOW_MS) } },
        _avg: { memoryBytes: true, replicas: true },
    });
    return new Map(
        samples.flatMap(({ appId, _avg: { memoryBytes, replicas } }) =>
            memoryBytes && replicas ? [[appId, memoryBytes / Math.max(replicas, 1)] as const] : [],
        ),
    );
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
