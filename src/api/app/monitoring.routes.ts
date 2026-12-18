import { bind } from "@/api/bind";
import monitoringService from "@/server/apps/monitoring.service";
import computeService from "@/server/compute/compute.service";
import computeServerService from "@/server/compute/compute-server.service";
import metricsHistoryService, { serversLivePoint } from "@/server/metrics/metrics-history.service";
import usageSamplerService from "@/server/metrics/usage-sampler.service";
import volumeService from "@/server/runtime/volume.service";
import { monitoringContracts as contracts } from "@/shared/contracts/app/monitoring";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

async function readyComputes(organizationId: string, computeId?: string) {
    const computes = await computeService.getAllForOrganization(organizationId);
    return computes.filter(({ id, status }) => status === "READY" && (!computeId || id === computeId));
}

async function serversOf(compute: { id: string; name: string }) {
    try {
        const servers = await computeServerService.getServerResourceUsage(compute.id);
        return servers.map((server) => ({ ...server, computeId: compute.id, computeName: compute.name }));
    } catch (error) {
        console.warn(
            `Skipping server usage for compute ${compute.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
    }
}

function readable<T extends { appId: string; computeId: string }>(session: UserSession, rows: T[], computeId?: string) {
    return rows.filter(
        (row) =>
            UserGroupUtils.sessionHasReadAccessForApp(session, row.appId) &&
            (!computeId || row.computeId === computeId),
    );
}

export const monitoringRoutes = [
    bind(contracts.listMonitoringComputes, async ({ identity: { session } }) => {
        const computes = await computeService.getAllForOrganization(session.organizationId);
        return computes.map(({ id, name, status }) => ({ id, name, status }));
    }),
    bind(contracts.getServerUsage, async ({ identity: { session }, query }) => {
        const computes = await readyComputes(session.organizationId, query.computeId);
        return (await Promise.all(computes.map(serversOf))).flat();
    }),
    bind(contracts.getAppUsage, async ({ identity: { session }, query }) =>
        readable(session, await monitoringService.getMonitoringForAllApps(session.organizationId), query.computeId),
    ),
    // What each Volume's filesystem uses, as an App's usage shows it, where a running Replica mounts it.
    bind(contracts.getVolumeUsage, async ({ identity: { session }, query }) => {
        const computes = await readyComputes(session.organizationId, query.computeId);
        const used = await usageSamplerService.volumeUsed(computes.map(({ id }) => id));
        return readable(
            session,
            await volumeService.usageOfOrganization(session.organizationId, used),
            query.computeId,
        );
    }),
    bind(contracts.getServerSeries, async ({ identity: { session }, query }) => {
        const computes = await readyComputes(session.organizationId, query.computeId);
        const ids = computes.map(({ id }) => id);
        // One Server's charts draw no Deployments: they belong to the Compute, not to the Server a Replica ran on.
        const [points, deployments] = await Promise.all([
            metricsHistoryService.serverSeries(ids, query.range, query.serverName),
            query.serverName
                ? []
                : metricsHistoryService.computeDeploymentMarkers(ids, query.range, {
                      appIds: UserGroupUtils.readableAppIds(session),
                  }),
        ]);
        const markers = deployments
            .filter(({ appId }) => UserGroupUtils.sessionHasReadAccessForApp(session, appId))
            .map(({ at, label, result }) => ({ at, label, result }));
        return { points, markers };
    }),
    bind(contracts.getLiveServerUsage, async ({ identity: { session }, query }) => {
        const computes = await readyComputes(session.organizationId, query.computeId);
        const usages = await Promise.all(computes.map(({ id }) => usageSamplerService.live(id)));
        const point = serversLivePoint(
            usages.filter((usage) => usage !== undefined),
            query.serverName,
        );
        return { point: point ?? null };
    }),
];
