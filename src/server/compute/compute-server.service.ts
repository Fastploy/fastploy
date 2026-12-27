import type { Prisma } from "@prisma/client";
import { LEAVING_SERVER_STATUSES } from "@/shared/model/compute-management.model";
import { type ServerInfoModel, type ServerRole, serverRolesOf } from "@/shared/model/server-info.model";
import type { ServerResourceModel } from "@/shared/model/server-resource.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import usageSamplerService from "../metrics/usage-sampler.service";
import drainService from "../runtime/drain.service";
import endpointsPort from "../runtime/endpoints.port";
import { type Lease, withLease } from "../utils/lease.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { computeOutage, serverConnected, serverForgettable } from "./server-connection.utils";
import { FIREWALL_EVIDENCE, firewallWorks } from "./server-firewall.utils";

/** A Server that has joined its Compute and is not being cleaned up. */
export const SERVER_MEMBER = {
    status: { notIn: ["ENROLLING", "CLEANED"] },
    cleanupTask: null,
} satisfies Prisma.ComputeNodeWhereInput;

const SERVER_FACTS = {
    id: true,
    name: true,
    roles: true,
    schedulable: true,
    architecture: true,
    cpuMillis: true,
    memoryBytes: true,
    osVersion: true,
    kernelVersion: true,
    containerdVersion: true,
    entranceAddress: true,
    observedPublicIpv4: true,
    status: true,
    lastSeenAt: true,
    lostAt: true,
    agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
    eventCursor: {
        select: {
            heartbeatAt: true,
            runtimeHealthy: true,
            memoryPressure: true,
            diskPressure: true,
            pidPressure: true,
        },
    },
    ...FIREWALL_EVIDENCE,
} as const;

const KEPT_ROLES: [ServerRole, string][] = [
    ["general", "Keep at least one Server with the Apps role."],
    ["database", "Keep at least one Server with the Databases role."],
    ["ingress", "Keep at least one Server with the Web traffic role."],
];

/** Every fact comes from the Server's row, its latest hello and its latest heartbeat; nothing asks the Server. */
class ComputeService {
    async countServers(computeId: string) {
        return dataAccess.client.computeNode.count({ where: { computeId, ...SERVER_MEMBER } });
    }

    async getServerInfo(computeId: string, now = new Date()): Promise<ServerInfoModel[]> {
        const rows = await dataAccess.client.computeNode.findMany({
            where: { computeId, ...SERVER_MEMBER },
            select: SERVER_FACTS,
            orderBy: { name: "asc" },
        });
        const outage = computeOutage(rows, now);
        return rows.map(({ agentSessions, eventCursor, memoryBytes, lostAt, ...server }) => ({
            name: server.name,
            forgettable: serverForgettable({ ...server, lostAt, agentSessions, eventCursor }, now, outage),
            connected: serverConnected(
                { sessionOpen: agentSessions.length > 0, heartbeatAt: eventCursor?.heartbeatAt },
                now,
            ),
            lost: lostAt !== null,
            os: server.osVersion,
            architecture: server.architecture,
            cpuMillis: server.cpuMillis,
            memoryBytes: memoryBytes === null ? null : Number(memoryBytes),
            ip: server.entranceAddress ?? server.observedPublicIpv4,
            kernelVersion: server.kernelVersion,
            containerdVersion: server.containerdVersion,
            runtimeHealthy: eventCursor?.runtimeHealthy ?? null,
            memoryOk: !eventCursor?.memoryPressure,
            diskOk: !eventCursor?.diskPressure,
            pidOk: !eventCursor?.pidPressure,
            firewallOk: firewallWorks(server) !== false,
            schedulable: server.schedulable,
            roles: serverRolesOf(server.roles),
        }));
    }

    /**
     * Each change reads the Servers inside it and writes through `lease.fenced`, which refuses once another change took
     * an expired lease over.
     */
    async withServerChangeLock<T>(computeId: string, change: (lease: Lease) => Promise<T>) {
        return withLease(`fastploy:compute-servers:${computeId}`, change);
    }

    /** The databases whose data is on one of the Compute's Servers. */
    async databasesOf(computeId: string) {
        const here = { sharedVolumeId: null, server: { computeId } };
        const databases = await dataAccess.client.app.findMany({
            where: { appType: { not: "APP" }, appVolumes: { some: here } },
            select: {
                id: true,
                name: true,
                environment: { select: { id: true, name: true } },
                project: { select: { id: true, name: true } },
                appVolumes: {
                    where: here,
                    orderBy: { createdAt: "asc" },
                    take: 1,
                    select: { id: true, movingSince: true, server: { select: { name: true } } },
                },
            },
            orderBy: [{ name: "asc" }, { id: "asc" }],
        });
        return databases.flatMap(({ id, name, environment, project, appVolumes }) =>
            appVolumes.map((volume) => ({
                id,
                name,
                projectId: project.id,
                projectName: project.name,
                environmentId: environment.id,
                environmentName: environment.name,
                serverName: volume.server?.name ?? "",
                volumeId: volume.id,
                moving: volume.movingSince !== null,
            })),
        );
    }

    /**
     * Each Replica that must move starts on another Server before it stops here; those keeping the client's address
     * only once resolvers forgot the Server.
     */
    async setServerRoles(computeId: string, nodeName: string, roles: ServerRole[]) {
        await this.withServerChangeLock(computeId, async (lease) => {
            const server = await this.member(computeId, nodeName);
            const lost = server.roles.filter((role) => !roles.includes(role as ServerRole));
            await this.assertRolesStay(computeId, server.id, lost);
            const leaves = { apps: lost.includes("general"), databases: lost.includes("database") };
            if (leaves.apps || leaves.databases) await drainService.assertMovable(server.id, nodeName, leaves);
            if (lost.includes("ingress"))
                await drainService.assertMovable(server.id, nodeName, {
                    apps: true,
                    databases: true,
                    entranceOnly: true,
                });
            await lease.fenced((transaction) =>
                transaction.computeNode.update({ where: { id: server.id }, data: { roles } }),
            );
        });
        liveChanges.publish({ topic: "compute", id: computeId });
        await drainService
            .relocate(computeId)
            .catch((error) => console.error(`[Compute] Replicas did not start moving off ${nodeName}.`, error));
    }

    /** Runs inside withServerChangeLock. */
    async assertAppsCanLeave(organizationId: string, computeId: string, nodeName: string) {
        const server = await this.member(computeId, nodeName);
        await this.assertRolesStay(computeId, server.id, server.roles);
        await drainService.assertRemovable(organizationId, server.id, nodeName);
    }

    private async member(computeId: string, nodeName: string) {
        const server = await dataAccess.client.computeNode.findFirst({
            where: { computeId, name: nodeName },
            select: { id: true, roles: true },
        });
        if (!server) throw new ServiceException(`Server ${nodeName} is not part of this Compute.`);
        return server;
    }

    /** Inside withServerChangeLock, what it reads stays true until the change ends. */
    private async assertRolesStay(computeId: string, serverId: string, lost: readonly string[]) {
        const others = await dataAccess.client.computeNode.findMany({
            where: { computeId, id: { not: serverId }, status: { notIn: LEAVING_SERVER_STATUSES } },
            select: { roles: true },
        });
        const missing = KEPT_ROLES.find(
            ([role]) => lost.includes(role) && !others.some(({ roles }) => roles.includes(role)),
        );
        if (missing) throw new ServiceException(missing[1]);
    }

    async setNodeStatus(computeId: string, nodeName: string, schedulable: boolean) {
        try {
            await dataAccess.client.computeNode.update({
                where: { computeId_name: { computeId, name: nodeName } },
                data: { schedulable },
            });
        } finally {
            liveChanges.publish({ topic: "compute", id: computeId });
        }
    }

    /** What stays is an App keeping its data there, which is down until the Server is back. */
    async withdrawEndpoints(computeId: string, nodeName: string) {
        await this.setNodeStatus(computeId, nodeName, false);
        await this.markEndpoints(computeId, nodeName, new Date());
    }

    async restoreEndpoints(computeId: string, nodeName: string) {
        await this.markEndpoints(computeId, nodeName, null);
        await this.setNodeStatus(computeId, nodeName, true);
    }

    private async markEndpoints(computeId: string, nodeName: string, withdrawnAt: Date | null) {
        await dataAccess.client.computeNode.update({
            where: { computeId_name: { computeId, name: nodeName } },
            data: { endpointsWithdrawnAt: withdrawnAt },
        });
        const late = await endpointsPort.changed(computeId);
        if (late.length > 0) console.warn(`[Compute] ${late.join(", ")} applied ${nodeName}'s endpoints late.`);
    }

    async getServerResourceUsage(computeId: string): Promise<ServerResourceModel[]> {
        const usage = await usageSamplerService.live(computeId);
        return [...(usage?.servers ?? [])]
            .map(([name, server]) => ({
                name,
                cpuUsage: server.cpuCores,
                cpuCapacity: server.cpuCapacity,
                ramUsage: server.memoryBytes,
                ramCapacity: server.memoryCapacity,
                diskUsageAbsolut: server.diskUsedBytes,
                diskUsageCapacity: server.diskCapacity,
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }
}
const computeService = new ComputeService();
export default computeService;
