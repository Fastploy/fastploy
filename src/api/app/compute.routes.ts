import type { Compute } from "@prisma/client";
import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import { agentsHost } from "@/server/compute/agent-request.service";
import computeService from "@/server/compute/compute.service";
import computeCredentialsService from "@/server/compute/compute-credentials.service";
import computeDecommissionService from "@/server/compute/compute-decommission.service";
import computeNodeService from "@/server/compute/compute-node.service";
import {
    countComputeApps,
    getEnvironmentIds,
    getProjectsForCompute,
    toLifecycleNode,
    withServerResources,
} from "@/server/compute/compute-page.utils";
import computeServerService from "@/server/compute/compute-server.service";
import computeSettingService from "@/server/compute/compute-setting.service";
import entranceService from "@/server/compute/entrance.service";
import { auditSecurityChange } from "@/server/compute/security-change.utils";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import serverInstallProgressService from "@/server/compute/server-install-progress.service";
import systemUpdateService from "@/server/compute/system-update.service";
import objectStorageConnectionService from "@/server/connections/object-storage-connection.service";
import { ParamService } from "@/server/platform/param.service";
import projectService from "@/server/projects/project.service";
import placementService from "@/server/runtime/placement.service";
import { computeContracts as contracts } from "@/shared/contracts/app/compute";
import { BUILD_RESOURCE_DEFAULTS, type BuildSettingsModel } from "@/shared/model/build-settings.model";
import { countComputeWorkloads, toComputeSummary } from "@/shared/model/compute-management.model";
import type { ServerRole } from "@/shared/model/server-info.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { systemUpdateActionLabels } from "@/shared/model/system-updates.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { Constants } from "@/shared/utils/constants";

/**
 * The setup code is not in it: the installer asks on the terminal, so no command line, where `ps` shows it, holds it.
 */
const installerCommand = () => `curl --proto '=https' --tlsv1.2 -fsSL https://${agentsHost()}/install.sh | sudo sh`;

async function serverSetup(computeId: string, roles?: ServerRole[]) {
    const setupCode = await serverEnrollmentService.issueSetupCode(computeId, roles);
    return { computeId, installerCommand: installerCommand(), setupCode };
}

const unlessUnreachable = <T>(read: () => Promise<T>, label: string) =>
    CatchUtils.resultOrUndefined(read, label, { logError: false });

async function listComputes(organizationId: string) {
    const [computes, projects] = await Promise.all([
        computeService.getAllForOrganization(organizationId),
        projectService.getAll(organizationId),
    ]);
    return Promise.all(
        computes.map(async (compute) => {
            const serverCount =
                compute.status === "READY" ? await computeServerService.countServers(compute.id) : undefined;
            return toComputeSummary(compute, {
                serverCount,
                ...countComputeWorkloads(compute.id, projects),
            });
        }),
    );
}

async function computeVolumes(computeId: string) {
    const { _count, _sum } = await dataAccess.client.appVolume.aggregate({
        where: { sharedVolumeId: null, app: { environment: { computeId } } },
        _count: { _all: true },
        _sum: { size: true },
    });
    return { count: _count._all, requestedMb: _sum.size ?? 0 };
}

async function computePage(organizationId: string, compute: Compute) {
    const identity = {
        id: compute.id,
        name: compute.name,
        status: compute.status,
    };
    const projects = getProjectsForCompute(await projectService.getAll(organizationId), compute.id);
    const environmentIds = getEnvironmentIds(projects, compute.id);
    const workloads = {
        volumes: await computeVolumes(compute.id),
        environmentCount: environmentIds.size,
        appCount: countComputeApps(projects, environmentIds),
        projects: projects.map(({ id, name }) => ({ id, name })),
    };
    if (compute.status === "DECOMMISSIONING") {
        return {
            compute: identity,
            servers: null,
            shortestRoom: null,
            lifecycleNodes: [],
            publicAddresses: [],
            ...workloads,
        };
    }
    const [serverInfo, resources, lifecycleNodes, shortestRoom] = await Promise.all([
        computeServerService.getServerInfo(compute.id),
        unlessUnreachable(() => computeServerService.getServerResourceUsage(compute.id), "Compute resources"),
        computeNodeService.getAllForCompute(organizationId, compute.id),
        placementService.shortestRoom(compute.id),
    ]);
    const servers = withServerResources(serverInfo, resources);
    return {
        compute: identity,
        servers,
        shortestRoom,
        lifecycleNodes: lifecycleNodes.map(toLifecycleNode),
        publicAddresses: compute.entranceAddresses,
        ...workloads,
    };
}

async function buildSettings(computeId: string) {
    const number = (name: string, fallback: number) => computeSettingService.getNumber(computeId, name, fallback);
    const [memoryLimit, memoryReservation, cpuLimit, cpuReservation, buildServer] = await Promise.all([
        number(ParamService.BUILD_MEMORY_LIMIT, BUILD_RESOURCE_DEFAULTS.memoryLimit),
        number(ParamService.BUILD_MEMORY_RESERVATION, BUILD_RESOURCE_DEFAULTS.memoryReservation),
        number(ParamService.BUILD_CPU_LIMIT, BUILD_RESOURCE_DEFAULTS.cpuLimit),
        number(ParamService.BUILD_CPU_RESERVATION, BUILD_RESOURCE_DEFAULTS.cpuReservation),
        computeSettingService.getString(computeId, ParamService.BUILD_SERVER),
    ]);
    return { memoryLimit, memoryReservation, cpuLimit, cpuReservation, buildServer };
}

/**
 * A Build Server is named by one of the Compute's Servers: builds look it up by name, and a name no Server has would
 * refuse every deploy of the Compute until the setting changed.
 */
async function assertBuildServer(computeId: string, buildServer: string | null | undefined) {
    if (!buildServer || buildServer === Constants.BUILD_SERVER_AUTOMATIC_VALUE) return;
    const server = await dataAccess.client.computeNode.findFirst({
        where: { computeId, name: buildServer },
        select: { id: true },
    });
    if (!server)
        throw new ServiceException(`No Server of this Compute is named ${buildServer}. Choose one of its Servers.`);
}

async function saveBuildSettings(computeId: string, settings: BuildSettingsModel) {
    await assertBuildServer(computeId, settings.buildServer);
    const saveOrDelete = async (key: string, value: string | number | null | undefined) => {
        if (value !== null && value !== undefined && value !== "") {
            await computeSettingService.save(computeId, key, String(value));
        } else {
            await computeSettingService.delete(computeId, key);
        }
    };
    await saveOrDelete(ParamService.BUILD_MEMORY_LIMIT, settings.memoryLimit);
    await saveOrDelete(ParamService.BUILD_MEMORY_RESERVATION, settings.memoryReservation);
    await saveOrDelete(ParamService.BUILD_CPU_LIMIT, settings.cpuLimit);
    await saveOrDelete(ParamService.BUILD_CPU_RESERVATION, settings.cpuReservation);
    await saveOrDelete(ParamService.BUILD_SERVER, settings.buildServer);
}

async function imageBuckets(organizationId: string) {
    const connections = await objectStorageConnectionService.getAll(organizationId);
    return connections.filter(({ managed }) => !managed).map(({ id, name }) => ({ id, name }));
}

async function registryStorage(organizationId: string, computeId: string) {
    const [location, storageConnections, server] = await Promise.all([
        computeSettingService.getString(computeId, ParamService.REGISTRY_SOTRAGE_LOCATION),
        imageBuckets(organizationId),
        dataAccess.client.computeCredential.findFirst({
            where: { computeId, consumer: "REGISTRY", encryptedCredential: { not: null } },
            select: { server: { select: { name: true } } },
        }),
    ]);
    const own = storageConnections.some(({ id }) => id === location);
    return {
        location: own && location ? location : Constants.FASTPLOY_REGISTRY_LOCATION,
        storageConnections,
        servedBy: server?.server.name ?? null,
    };
}

async function setRegistryStorage(organizationId: string, computeId: string, location: string) {
    if (location === Constants.FASTPLOY_REGISTRY_LOCATION)
        await computeSettingService.delete(computeId, ParamService.REGISTRY_SOTRAGE_LOCATION);
    else if ((await imageBuckets(organizationId)).some(({ id }) => id === location))
        await computeSettingService.save(computeId, ParamService.REGISTRY_SOTRAGE_LOCATION, location);
    else throw new ServiceException("Choose Fastploy's storage or one of your Storage Connections.");
    // The other storage holds none of the PostgreSQL images, so the next run copies them again.
    await dataAccess.client.compute.update({ where: { id: computeId }, data: { postgresImagesMirrored: null } });
    await computeCredentialsService.deliver(computeId);
}

export const computeRoutes = [
    bind(contracts.listComputes, ({ identity }) => listComputes(identity.session.organizationId)),
    bind(contracts.createCompute, async ({ identity, body: { name } }) => {
        const { organizationId } = identity.session;
        const compute = await computeService.create(organizationId, name);
        try {
            return { ...(await serverSetup(compute.id)), computeName: compute.name };
        } catch (error) {
            await computeDecommissionService
                .deleteByIdForOrganization(organizationId, compute.id, compute.name)
                .catch((cleanupError) => console.error("Failed to roll back Compute creation.", cleanupError));
            throw error;
        }
    }),
    bind(contracts.createServerSetup, async ({ body: { roles }, resolved: { compute } }) => {
        if (compute.status === "DECOMMISSIONING") throw new ServiceException("This Compute is being removed.");
        return serverSetup(compute.id, roles);
    }),
    bind(contracts.getServerInstall, ({ body: { setupCode }, resolved: { compute } }) =>
        serverInstallProgressService.installOf(compute.id, setupCode),
    ),
    bind(contracts.getCompute, ({ identity, resolved: { compute } }) =>
        computePage(identity.session.organizationId, compute),
    ),
    bind(contracts.listComputeDatabases, ({ resolved: { compute } }) => computeServerService.databasesOf(compute.id)),
    bind(contracts.setServerRoles, async ({ body: { server, roles }, resolved: { compute } }) => {
        await computeServerService.setServerRoles(compute.id, server, roles);
        // Roles are saved even when DNS cannot be written now: the entrances' minute pass writes it again.
        try {
            await entranceService.publish(compute.id);
        } catch (error) {
            console.error(`[Entrances] Compute ${compute.id} not published yet.`, error);
        }
        return undefined;
    }),
    bind(contracts.getComputeRemoval, ({ identity, resolved: { compute } }) =>
        computeDecommissionService.getRemovalContext(identity.session.organizationId, compute.id),
    ),
    bind(contracts.getComputeDecommission, ({ identity, resolved: { compute } }) =>
        computeDecommissionService.getState(identity.session.organizationId, compute.id),
    ),
    bind(contracts.removeCompute, async ({ identity, body, resolved: { compute } }) => {
        const result = await computeDecommissionService.requestCompute(
            identity.session.organizationId,
            compute.id,
            body.confirmation,
            body.mode,
            body.eraseData,
        );
        return { deleted: result.deleted };
    }),
    bind(contracts.retryComputeCleanup, async ({ identity, resolved: { compute } }) => {
        await computeDecommissionService.retryCompute(identity.session.organizationId, compute.id);
        return undefined;
    }),
    bind(contracts.removeServer, async ({ identity, body: { server, eraseData }, resolved: { compute } }) => {
        await computeDecommissionService.requestNode(identity.session.organizationId, compute.id, server, eraseData);
        return undefined;
    }),
    bind(contracts.retryServerCleanup, async ({ identity, body: { server }, resolved: { compute } }) => {
        await computeDecommissionService.retryNode(identity.session.organizationId, compute.id, server);
        return undefined;
    }),
    bind(contracts.keepServer, async ({ identity, body: { server }, resolved: { compute } }) => {
        await computeDecommissionService.keepNode(identity.session.organizationId, compute.id, server);
        return undefined;
    }),
    bind(contracts.forgetServer, async ({ identity, body: { server, confirmation }, resolved: { compute } }) => {
        await computeDecommissionService.forgetNode(identity.session.organizationId, compute.id, server, confirmation);
        return undefined;
    }),
    bind(contracts.getBuildSettings, ({ resolved: { compute } }) => buildSettings(compute.id)),
    bind(contracts.saveBuildSettings, async ({ body, resolved: { compute } }) => {
        await saveBuildSettings(compute.id, body);
        return undefined;
    }),
    bind(contracts.getRegistryStorage, ({ identity, resolved: { compute } }) =>
        registryStorage(identity.session.organizationId, compute.id),
    ),
    bind(
        contracts.setRegistryStorage,
        async ({ identity, body: { registryStorageLocation }, resolved: { compute } }) => {
            await setRegistryStorage(identity.session.organizationId, compute.id, registryStorageLocation);
            return undefined;
        },
    ),
    bind(contracts.getSystemUpdates, ({ resolved: { compute } }) => systemUpdateService.getView(compute.id)),
    bind(contracts.saveSystemUpdateSettings, async ({ identity, body: settings, resolved: { compute } }) => {
        await systemUpdateService.saveSettings(compute.id, settings);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.updates.settings",
            summary: "Changed the system update settings",
            metadata: settings,
        });
        return undefined;
    }),
    bind(contracts.startSystemUpdate, async ({ identity, body: { action, serverId }, resolved: { compute } }) => {
        await systemUpdateService.start(compute.id, action, serverId, identity.session.email);
        await auditSecurityChange(identity.session, compute.id, {
            action: "security.updates.start",
            summary: `Started: ${systemUpdateActionLabels[action]}`,
            metadata: { action, nodeId: serverId },
        });
        return undefined;
    }),
];
