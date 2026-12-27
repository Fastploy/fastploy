import { Prisma } from "@prisma/client";
import * as z from "zod";
import type { AgentNetConfig } from "@/shared/agent-protocol/v1/net";
import { PUBLIC_DATABASE_TYPES } from "@/shared/model/public-database.model";
import { trafficRule } from "@/shared/model/traffic-rule.model";
import dataAccess from "../adapters/db.client";
import { POOLER_PORTS } from "../apps/connection-pooler.utils";
import { databasePort, isGatePort } from "../apps/public-database.utils";
import { taskRole } from "../backups/backup-task.utils";
import { ENDPOINT_WORK, signalNodeWork } from "../compute/node-work-signal.utils";
import {
    freePrivateAddresses,
    type NetPlanCompute,
    type NetPlanRules,
    type NetworkPlan,
    networkPlan,
} from "./network-plan.utils";
import { volumeWorkload } from "./workload-ownership.utils";

/** When another process took one meanwhile. */
const ALLOCATION_ATTEMPTS = 5;

const isUniqueViolation = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

const rulesSelect = {
    appType: true,
    inboundTraffic: true,
    outboundTraffic: true,
    networkPolicyPeerAppIds: true,
    connectionPooling: true,
    publicDomain: true,
    appPorts: { select: { port: true } },
    publicPorts: { select: { port: true, protocol: true, publicPort: true, keepClientAddress: true } },
} satisfies Prisma.AppSelect;
type RulesSource = Prisma.AppGetPayload<{ select: typeof rulesSelect }>;

const peerIds = z.array(z.string());
/** A rule the App does not hold a known value of admits and reaches nothing. */
const ruleOf = (value: string) => trafficRule.catch("DENY_ALL").parse(value);

/** A MySQL's or MariaDB's public access is the proxy's instead. */
const translatedPorts = (app: Pick<RulesSource, "appType" | "publicPorts">) =>
    app.publicPorts.filter((exposure) => !isGatePort(app.appType, exposure));

const isPublicDatabase = (app: Pick<RulesSource, "appType" | "publicDomain">) =>
    !!app.publicDomain && (PUBLIC_DATABASE_TYPES as readonly string[]).includes(app.appType);

/** An unreadable peer list narrows to none. */
function trafficRulesOf(app: RulesSource): NetPlanRules {
    const peers = app.networkPolicyPeerAppIds ? peerIds.catch([]).parse(JSON.parse(app.networkPolicyPeerAppIds)) : null;
    const ports = new Map(
        translatedPorts(app).map(({ port, protocol }) => {
            const value = protocol === "UDP" ? "UDP" : "TCP";
            return [`${value}/${port}`, { port, protocol: value } as const];
        }),
    );
    const ownPort = databasePort({ appType: app.appType, appPorts: app.appPorts });
    return {
        inbound: ruleOf(app.inboundTraffic),
        outbound: ruleOf(app.outboundTraffic),
        peers,
        ports: [...ports.values()].toSorted((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol)),
        proxyPorts: isPublicDatabase(app) ? [ownPort] : [],
        pooler: hasPooler(app)
            ? {
                  ports: Object.values(POOLER_PORTS).toSorted((a, b) => a - b),
                  database: ownPort,
                  public: app.publicDomain ? POOLER_PORTS.transaction : null,
              }
            : null,
    };
}

const hasPooler = (app: Pick<RulesSource, "appType" | "connectionPooling">) =>
    app.appType === "POSTGRES" && app.connectionPooling;

/** fp0's gateway is the subnet's first address. */
function gatewayOf(subnet: string): string | null {
    const [network] = subnet.split("/");
    const parts = network?.split(".").map(Number) ?? [];
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return null;
    parts[3] += 1;
    return parts.join(".");
}

const IPV4_AND_PORT = /^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/;

/**
 * Every App gets a stable address in 10.43.0.0/16. The document is the same for every Server of the Compute and is made
 * whenever a Server's work is made, so a new revision reaches a Server only when it changed.
 */
class NetConfigService {
    async desiredFor(computeId: string): Promise<NetworkPlan> {
        const apps = await this.ensureAddresses(computeId);
        const [aliases, replicas, tasks, cronRuns, compute] = await Promise.all([
            dataAccess.client.stackMember.findMany({
                where: { app: { environment: { computeId } } },
                select: { appId: true, serviceName: true, createdAt: true },
            }),
            dataAccess.client.replica.findMany({
                where: { app: { environment: { computeId } } },
                select: {
                    appId: true,
                    role: true,
                    address: true,
                    ready: true,
                    servedSince: true,
                    desiredState: true,
                    app: { select: { appType: true } },
                    server: { select: { endpointsWithdrawnAt: true, lostAt: true } },
                },
            }),
            // A task reaches what its App reaches while it runs; the backup runner's reach the App and the Backups'
            // storage, whatever the App's Traffic rules.
            dataAccess.client.task.findMany({
                where: { server: { computeId }, finishedAt: null, address: { not: null }, appId: { not: null } },
                select: { appId: true, address: true, source: true },
            }),
            // A scheduled run of a Cron job is a task its Server's Agent started itself.
            dataAccess.client.appJobRun.findMany({
                where: { server: { computeId }, status: "RUNNING", address: { not: null } },
                select: { appId: true, address: true },
            }),
            this.computeOf(computeId),
        ]);
        return networkPlan(
            apps,
            aliases.map(({ appId, serviceName, createdAt }) => ({ appId, name: serviceName, createdAt })),
            // A Server about to restart or declared lost has its Replicas out of every endpoint.
            replicas.map(({ server, role, app, ...replica }) => {
                const reachable = server.endpointsWithdrawnAt === null && server.lostAt === null;
                return {
                    ...replica,
                    // A WAL stream's Replicas are no endpoints.
                    role: role === "POOLER" || role === "BACKUP" ? role : ("APP" as const),
                    ready: replica.ready && reachable,
                    servedSince: reachable && app.appType !== "APP" ? replica.servedSince : null,
                };
            }),
            compute,
            [
                ...tasks.flatMap(({ appId, address, source }) =>
                    appId && address ? [{ appId, address, role: taskRole(source) }] : [],
                ),
                ...cronRuns.flatMap(({ appId, address }) =>
                    address ? [{ appId, address, role: "TASK" as const }] : [],
                ),
            ],
        );
    }

    private async computeOf(computeId: string): Promise<NetPlanCompute> {
        const [servers, compute, moved, returned] = await Promise.all([
            dataAccess.client.computeNode.findMany({
                where: { computeId },
                select: { id: true, roles: true, meshAddress: true, containerSubnet: true },
            }),
            dataAccess.client.compute.findUnique({ where: { id: computeId }, select: { registryHost: true } }),
            dataAccess.client.workloadOwnership.findMany({
                where: { server: { computeId }, movedFrom: { not: null } },
                select: { workload: true, movedFrom: true, epoch: true },
            }),
            // Its copy is answered "moved" until a restore that did not swap gives it back, or its Server moved it to
            // returned/.
            dataAccess.client.returnedVolume.findMany({
                where: { server: { computeId }, returnedAt: null },
                select: { handle: true, serverId: true, epoch: true },
                orderBy: { handle: "asc" },
            }),
        ]);
        const registry = compute?.registryHost?.trim() ?? "";
        return {
            hosts: servers.flatMap(({ containerSubnet }) => gatewayOf(containerSubnet ?? "") ?? []),
            registry: IPV4_AND_PORT.test(registry) ? [registry] : [],
            servers,
            moved: [
                ...moved.flatMap(({ movedFrom, ...row }) => (movedFrom ? [{ ...row, movedFrom }] : [])),
                ...returned.map(({ handle, serverId, epoch }) => ({
                    workload: volumeWorkload(handle),
                    movedFrom: serverId,
                    epoch,
                })),
            ],
        };
    }

    /** Without the document, the probed takeover set stays as it was. */
    async recordApplied(serverId: string, revision: string, applied?: AgentNetConfig): Promise<void> {
        const takeover = applied?.servers.map(({ server }) => server).filter((id) => id !== serverId);
        await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: { netAppliedRevision: revision, ...(takeover ? { netTakeover: takeover } : {}) },
        });
    }

    async publish(computeId: string): Promise<void> {
        const servers = await dataAccess.client.computeNode.findMany({
            where: { computeId, capabilities: { has: "net" } },
            select: { id: true, netAppliedRevision: true },
        });
        if (servers.length === 0) return;
        const { revision } = await this.desiredFor(computeId);
        for (const { id, netAppliedRevision } of servers)
            if (netAppliedRevision !== revision) signalNodeWork(id, ENDPOINT_WORK);
    }

    async publishForServer(serverId: string): Promise<void> {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { computeId: true },
        });
        if (server) await this.publish(server.computeId);
    }

    async publishForEnvironment(environmentId: string): Promise<void> {
        const environment = await dataAccess.client.environment.findUnique({
            where: { id: environmentId },
            select: { computeId: true },
        });
        if (environment) await this.publish(environment.computeId);
    }

    /**
     * An App with an address of another Compute (its Environment moved) gets a new one. Two processes allocating at
     * once collide on the unique address; the loser reads again and tries the next free ones.
     */
    private async ensureAddresses(computeId: string) {
        for (let attempt = 1; ; attempt++) {
            const apps = await dataAccess.client.app.findMany({
                where: { environment: { computeId } },
                select: {
                    id: true,
                    name: true,
                    environmentId: true,
                    ...rulesSelect,
                    privateAddresses: { select: { address: true, computeId: true, role: true } },
                },
                orderBy: { createdAt: "asc" },
            });
            const addressOf = (app: (typeof apps)[number], role: string) =>
                app.privateAddresses.find((held) => held.role === role && held.computeId === computeId)?.address;
            const lacking = apps.flatMap((app) => [
                ...(addressOf(app, "APP") ? [] : [{ appId: app.id, role: "APP" }]),
                ...(hasPooler(app) && !addressOf(app, "POOLER") ? [{ appId: app.id, role: "POOLER" }] : []),
            ]);
            if (lacking.length === 0) {
                return apps.map((app) => ({
                    id: app.id,
                    name: app.name,
                    environmentId: app.environmentId,
                    address: addressOf(app, "APP") ?? "",
                    poolerAddress: hasPooler(app) ? addressOf(app, "POOLER") : null,
                    rules: trafficRulesOf(app),
                    exposures: translatedPorts(app),
                }));
            }
            const taken = await dataAccess.client.privateAddress.findMany({
                where: { computeId },
                select: { address: true },
            });
            const free = freePrivateAddresses(
                taken.map(({ address }) => address),
                lacking.length,
            );
            if (free.length < lacking.length) throw new Error(`Compute ${computeId} has no private address left.`);
            try {
                await dataAccess.client.$transaction(
                    lacking.map(({ appId, role }, index) =>
                        dataAccess.client.privateAddress.upsert({
                            where: { appId_role: { appId, role } },
                            create: { appId, role, computeId, address: free[index] },
                            update: { computeId, address: free[index] },
                        }),
                    ),
                );
            } catch (error) {
                if (!isUniqueViolation(error) || attempt >= ALLOCATION_ATTEMPTS) throw error;
            }
        }
    }
}

const netConfigService = new NetConfigService();
export default netConfigService;
