import { Prisma } from "@prisma/client";
import * as z from "zod";
import type { AgentHello } from "@/shared/agent-protocol/v1/hello";
import type { agentMeshReportZodModel } from "@/shared/agent-protocol/v1/reports";
import { meshConfigResultZodModel, meshConfigZodModel } from "@/shared/agent-protocol/v1/work";
import dataAccess from "../adapters/db.client";
import { databaseNow } from "../utils/database-now.utils";
import { eachApart } from "../utils/pass.utils";
import {
    type AppliedDocument,
    FAILED_PATH_MS,
    type MeshHub,
    type MeshObservation,
    type MeshPair,
    type MeshPath,
    type MeshServer,
    type MeshStep,
    meshDocuments,
    type PlannedDocument,
    planMesh,
} from "./mesh-planner.service";
import { signalNodeWork } from "./node-work-signal.utils";

const serverEndpointsZodModel = z.strictObject({
    public: z.string().max(64).nullable(),
    lan: z.array(z.cidrv4()).max(64),
});
type ServerEndpoints = z.infer<typeof serverEndpointsZodModel>;

type MeshReport = z.infer<typeof agentMeshReportZodModel>;

const NO_ENDPOINTS: ServerEndpoints = { public: null, lan: [] };

export function endpointsOf(value: unknown): ServerEndpoints {
    const parsed = serverEndpointsZodModel.safeParse(value);
    return parsed.success ? parsed.data : NO_ENDPOINTS;
}

const serverSelect = {
    id: true,
    name: true,
    meshAddress: true,
    containerSubnet: true,
    wgPublicKey: true,
    reachability: true,
    endpoints: true,
    capabilities: true,
    meshReport: true,
    meshReportedAt: true,
} satisfies Prisma.ComputeNodeSelect;

type ServerRow = Prisma.ComputeNodeGetPayload<{ select: typeof serverSelect }>;
type Client = Prisma.TransactionClient | typeof dataAccess.client;

const meshMembers = (computeId: string) =>
    ({
        computeId,
        generation: 2,
        revokedAt: null,
        fencedAt: null,
        wgPublicKey: { not: null },
        meshAddress: { not: null },
    }) satisfies Prisma.ComputeNodeWhereInput;

function asMeshServer(row: ServerRow): MeshServer {
    const endpoints = endpointsOf(row.endpoints);
    return {
        id: row.id,
        name: row.name,
        meshAddress: row.meshAddress as string,
        publicKey: row.wgPublicKey as string,
        reachability: row.reachability === "PUBLIC" || row.reachability === "NAT" ? row.reachability : null,
        publicEndpoint: endpoints.public,
        lan: endpoints.lan,
        containerSubnet: row.containerSubnet,
        hubCapable: row.capabilities.includes("mesh.hub"),
    };
}

const reportPeersZodModel = z.object({
    collectedAt: z.string(),
    peers: z.array(z.object({ server: z.string(), lastHandshakeAt: z.string().nullable() })),
});

/** Both times are the Agent's clock, so the planner never compares it with the control plane's. */
export function handshakeAgesOf(report: unknown): Record<string, number | null> {
    const parsed = reportPeersZodModel.safeParse(report);
    if (!parsed.success) return {};
    const collected = Date.parse(parsed.data.collectedAt);
    return Object.fromEntries(
        parsed.data.peers.map((peer) => {
            const at = peer.lastHandshakeAt ? Date.parse(peer.lastHandshakeAt) : Number.NaN;
            return [
                peer.server,
                Number.isNaN(at) || Number.isNaN(collected) ? null : Math.max(0, (collected - at) / 1000),
            ];
        }),
    );
}

function appliedOf(row: { createdAt: Date; payload: unknown; data: unknown }): AppliedDocument[] {
    const payload = meshConfigZodModel.safeParse(row.payload);
    if (!payload.success) return [];
    const data = meshConfigResultZodModel.safeParse(row.data);
    return [{ createdAt: row.createdAt, payload: payload.data, reverted: data.success ? data.data.reverted : [] }];
}

const asPair = (row: Prisma.ComputeMeshPairGetPayload<object>): MeshPair => ({
    serverAId: row.serverAId,
    serverBId: row.serverBId,
    path: row.path as MeshPath,
    step: row.step as MeshStep | null,
    target: row.target as MeshPath | null,
    stepStartedAt: row.stepStartedAt,
    stepServerId: row.stepServerId,
    pathSince: row.pathSince,
    lanFailedUntil: row.lanFailedUntil,
    lanFailures: row.lanFailures,
    lanFailedAddresses: row.lanFailedAddresses,
    directFailedUntil: row.directFailedUntil,
    deadSince: row.deadSince,
});

const samePair = (x: MeshPair, y: MeshPair) =>
    x.path === y.path &&
    x.step === y.step &&
    x.target === y.target &&
    x.stepStartedAt?.getTime() === y.stepStartedAt?.getTime() &&
    x.stepServerId === y.stepServerId &&
    x.pathSince?.getTime() === y.pathSince?.getTime() &&
    x.lanFailures === y.lanFailures &&
    x.lanFailedAddresses === y.lanFailedAddresses &&
    x.lanFailedUntil?.getTime() === y.lanFailedUntil?.getTime() &&
    x.directFailedUntil?.getTime() === y.directFailedUntil?.getTime() &&
    x.deadSince?.getTime() === y.deadSince?.getTime();

async function loadCompute(client: Client, computeId: string) {
    const rows = await client.computeNode.findMany({ where: meshMembers(computeId), select: serverSelect });
    const pairs = (await client.computeMeshPair.findMany({ where: { computeId } })).map(asPair);
    const compute = await client.compute.findUnique({
        where: { id: computeId },
        select: { meshHubId: true, meshNextHubId: true, meshHubChangeStartedAt: true },
    });
    const hub: MeshHub = {
        id: compute?.meshHubId ?? null,
        nextId: compute?.meshNextHubId ?? null,
        changeStartedAt: compute?.meshHubChangeStartedAt ?? null,
    };
    return { rows, servers: rows.map(asMeshServer), pairs, hub };
}

const sameHub = (x: MeshHub, y: MeshHub) =>
    x.id === y.id && x.nextId === y.nextId && x.changeStartedAt?.getTime() === y.changeStartedAt?.getTime();

/** A report from a Server just back, or still busy with other work, says nothing about a peer yet. */
async function loadSince(client: Client, ids: string[]) {
    const sessions = await client.agentSession.findMany({
        where: { serverId: { in: ids }, closedAt: null },
        select: { serverId: true, connectedAt: true },
    });
    const applied = await client.agentWork.groupBy({
        by: ["serverId"],
        where: { serverId: { in: ids }, kind: "mesh.config", state: "SUCCEEDED" },
        _max: { finishedAt: true },
    });
    return {
        connected: new Map(sessions.map(({ serverId, connectedAt }) => [serverId, connectedAt])),
        applied: new Map(applied.map(({ serverId, _max }) => [serverId, _max.finishedAt])),
    };
}

async function loadObservations(client: Client, rows: ServerRow[], pairs: MeshPair[], now: Date) {
    const starts = pairs.flatMap((pair) => (pair.stepStartedAt ? [pair.stepStartedAt.getTime()] : []));
    const since = new Date(Math.min(now.getTime() - FAILED_PATH_MS, ...starts));
    const applied = await client.agentWork.findMany({
        where: {
            serverId: { in: rows.map(({ id }) => id) },
            kind: "mesh.config",
            state: "SUCCEEDED",
            createdAt: { gte: since },
        },
        select: { serverId: true, createdAt: true, payload: true, data: true },
    });
    const settled = await loadSince(
        client,
        rows.map(({ id }) => id),
    );
    return new Map<string, MeshObservation>(
        rows.map((row) => [
            row.id,
            {
                reportedAt: row.meshReportedAt,
                handshakeAges: handshakeAgesOf(row.meshReport),
                applied: applied.filter(({ serverId }) => serverId === row.id).flatMap(appliedOf),
                connectedSince: settled.connected.get(row.id) ?? null,
                appliedSince: settled.applied.get(row.id) ?? null,
            },
        ]),
    );
}

async function savePairs(
    transaction: Prisma.TransactionClient,
    computeId: string,
    before: MeshPair[],
    after: MeshPair[],
) {
    const kept = new Set(after.map((pair) => `${pair.serverAId}|${pair.serverBId}`));
    const gone = before.filter((pair) => !kept.has(`${pair.serverAId}|${pair.serverBId}`));
    for (const pair of gone) {
        await transaction.computeMeshPair.deleteMany({
            where: { serverAId: pair.serverAId, serverBId: pair.serverBId },
        });
    }
    const known = new Map(before.map((pair) => [`${pair.serverAId}|${pair.serverBId}`, pair]));
    for (const pair of after) {
        const previous = known.get(`${pair.serverAId}|${pair.serverBId}`);
        if (previous && samePair(previous, pair)) continue;
        const { serverAId, serverBId, ...state } = pair;
        await transaction.computeMeshPair.upsert({
            where: { serverAId_serverBId: { serverAId, serverBId } },
            create: { computeId, serverAId, serverBId, ...state },
            update: state,
        });
    }
}

class ServerMeshService {
    async desiredFor(serverId: string, at?: Date): Promise<PlannedDocument | null> {
        const now = at ?? (await databaseNow());
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { computeId: true },
        });
        if (!server) return null;
        const { servers, pairs, hub } = await loadCompute(dataAccess.client, server.computeId);
        return meshDocuments(servers, pairs, now, hub).get(serverId) ?? null;
    }

    /** Called whenever an input changed, and every minute while a step runs. */
    async replan(computeId: string, at?: Date) {
        // PostgreSQL's clock: a step's start is compared with when documents were made and reports arrived, both its.
        const now = at ?? (await databaseNow());
        const changed = await dataAccess.client.$transaction(async (transaction) => {
            await transaction.$queryRaw`SELECT id FROM "Compute" WHERE id = ${computeId} FOR UPDATE`;
            const { rows, servers, pairs, hub } = await loadCompute(transaction, computeId);
            const observations = await loadObservations(transaction, rows, pairs, now);
            const before = meshDocuments(servers, pairs, now, hub);
            const planned = planMesh({ servers, pairs, hub, observations, now });
            await savePairs(transaction, computeId, pairs, planned.pairs);
            if (!sameHub(hub, planned.hub)) {
                await transaction.compute.update({
                    where: { id: computeId },
                    data: {
                        meshHubId: planned.hub.id,
                        meshNextHubId: planned.hub.nextId,
                        meshHubChangeStartedAt: planned.hub.changeStartedAt,
                    },
                });
            }
            return servers
                .filter((server) => before.get(server.id)?.revision !== planned.documents.get(server.id)?.revision)
                .map(({ id }) => id);
        });
        for (const id of changed) signalNodeWork(id);
        return changed;
    }

    /** So a probe or a trial that never answers fails on time. */
    async replanSteps(at?: Date) {
        const now = at ?? (await databaseNow());
        const stepping = await dataAccess.client.computeMeshPair.findMany({
            where: { step: { not: null } },
            select: { computeId: true },
            distinct: ["computeId"],
        });
        const changingHub = await dataAccess.client.compute.findMany({
            where: { meshNextHubId: { not: null } },
            select: { id: true },
        });
        const computes = new Set([...stepping.map(({ computeId }) => computeId), ...changingHub.map(({ id }) => id)]);
        await eachApart(
            [...computes],
            1,
            (computeId) => `[Mesh] The paths of Compute ${computeId} did not advance.`,
            (computeId) => this.replan(computeId, now),
        );
    }

    /** A fenced hub is replaced at once. */
    async serverFenced(serverId: string) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { computeId: true },
        });
        if (server) await this.replan(server.computeId);
    }

    /** A key another Server holds is never moved to this one. */
    async recordFacts(serverId: string, facts: Pick<AgentHello["facts"], "mesh" | "addresses">) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { computeId: true, wgPublicKey: true, endpoints: true, generation: true },
        });
        if (server?.generation !== 2) return;
        const endpoints = endpointsOf(server.endpoints);
        const key = facts.mesh?.publicKey ?? server.wgPublicKey;
        const lan = facts.addresses.lan.filter((cidr) => z.cidrv4().safeParse(cidr).success);
        const sameLan = JSON.stringify(lan) === JSON.stringify(endpoints.lan);
        if (key === server.wgPublicKey && sameLan) return;
        let newKey = key !== server.wgPublicKey;
        try {
            await dataAccess.client.computeNode.update({
                where: { id: serverId },
                data: { wgPublicKey: key, endpoints: { ...endpoints, lan } },
            });
        } catch (error) {
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
            console.warn(`[Mesh] Server ${serverId} reported a WireGuard key another Server holds; it was refused.`);
            newKey = false;
            if (sameLan) return;
            await dataAccess.client.computeNode.update({
                where: { id: serverId },
                data: { endpoints: { ...endpoints, lan } },
            });
        }
        const changed = await this.replan(server.computeId);
        // The replan's documents before and after both hold the new key, so it never counts this Server's own as
        // changed; install step 7 waits for it.
        if (newKey && !changed.includes(serverId)) signalNodeWork(serverId);
    }

    async recordReport(serverId: string, report: MeshReport, at?: Date) {
        const now = at ?? (await databaseNow());
        const server = await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: { meshReport: report as Prisma.InputJsonValue, meshReportedAt: now },
            select: { computeId: true },
        });
        await this.replan(server.computeId, now);
    }

    async recordApplied(serverId: string, revision: string | null, succeeded: boolean) {
        const server = await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: succeeded && revision ? { meshAppliedRevision: revision } : {},
            select: { computeId: true },
        });
        await this.replan(server.computeId);
    }
}

const serverMeshService = new ServerMeshService();
export default serverMeshService;
