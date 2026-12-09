import alertService from "@/server/alerts/alert.service";
import monitoringService from "@/server/apps/monitoring.service";
import computeService from "@/server/compute/compute.service";
import computeServerService from "@/server/compute/compute-server.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import projectService from "@/server/projects/project.service";
import type { OutputOf } from "@/shared/api/client";
import type { overviewContracts } from "@/shared/contracts/app/overview";
import { countComputeWorkloads, toComputeOption, toComputeSummary } from "@/shared/model/compute-management.model";
import type { ServerResourceModel } from "@/shared/model/server-resource.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { computeResilience } from "@/shared/utils/compute-resilience.utils";
import { diskUsage } from "@/shared/utils/disk-usage.utils";
import { imageDeploymentSource } from "@/shared/utils/image-reference.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";

type Overview = OutputOf<typeof overviewContracts.getOverview>;
type OverviewDeployment = Overview["data"]["deployments"][number];

/** Enough recent Deployments to fill the list after access filtering, and to find each failure's reason. */
const RECENT_DEPLOYMENTS = 50;

const percent = (used: number, capacity: number) => (capacity > 0 ? (used / capacity) * 100 : undefined);

function toServerUsage(node: ServerResourceModel) {
    const disk = diskUsage(node);
    return {
        name: node.name,
        cpuPercent: percent(node.cpuUsage, node.cpuCapacity),
        ramPercent: percent(node.ramUsage, node.ramCapacity),
        diskPercent: disk.capacity > 0 ? disk.usedPercent : undefined,
    };
}

function toAggregatedUsage(nodes: ServerResourceModel[] | undefined) {
    if (!nodes || nodes.length === 0) return undefined;
    const totals = nodes.reduce(
        (acc, node) => ({
            cpuUsage: acc.cpuUsage + node.cpuUsage,
            cpuCapacity: acc.cpuCapacity + node.cpuCapacity,
            ramUsage: acc.ramUsage + node.ramUsage,
            ramCapacity: acc.ramCapacity + node.ramCapacity,
        }),
        { cpuUsage: 0, cpuCapacity: 0, ramUsage: 0, ramCapacity: 0 },
    );
    const disk = diskUsage(...nodes);
    return {
        cpuPercent: percent(totals.cpuUsage, totals.cpuCapacity),
        ramPercent: percent(totals.ramUsage, totals.ramCapacity),
        diskPercent: disk.capacity > 0 ? disk.usedPercent : undefined,
    };
}

async function loadComputeLiveState(compute: { id: string; status: string }) {
    if (compute.status !== "READY") return { servers: undefined, usageNodes: undefined };
    const [servers, usageNodes] = await Promise.all([
        computeServerService.getServerInfo(compute.id),
        CatchUtils.resultOrUndefined(() => computeServerService.getServerResourceUsage(compute.id)),
    ]);
    return { servers, usageNodes };
}

type RecentDeployment = Awaited<ReturnType<typeof appDeploymentService.getRecentForOrganization>>[number];

/** An image's tag, or the commit it built. */
function deploymentSource({ image, imageDigest, gitCommitHash }: RecentDeployment) {
    if (image) return imageDeploymentSource(image, imageDigest).tag ?? null;
    return gitCommitHash?.slice(0, 7) ?? null;
}

function toOverviewDeployment(entry: RecentDeployment): OverviewDeployment {
    return {
        id: entry.id,
        appId: entry.appId,
        appName: entry.app.name,
        projectId: entry.app.projectId,
        projectName: entry.app.project.name,
        environmentId: entry.app.environmentId,
        environmentName: entry.app.environment.name,
        status: entry.status,
        source: deploymentSource(entry),
        title: entry.gitCommitMessage?.trim().split("\n")[0] || entry.image || null,
        errorMessage: entry.errorMessage,
        createdAt: entry.createdAt.toISOString(),
    };
}

/** "Survives losing 1 Server" as the middle of a line: "survives losing 1 Server". */
function lowerFirst(text: string) {
    return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Only what the person may read; each Compute's live use for owners and admins. */
class OverviewService {
    async read(session: UserSession): Promise<Overview> {
        const isAdmin = UserGroupUtils.isAdmin(session);
        const computesPromise = isAdmin
            ? computeService.getAllForOrganization(session.organizationId)
            : Promise.resolve([]);
        // Each Compute's live state loads as soon as the Compute list does, alongside the rest.
        const [allProjects, computeResources, computeLiveStates, recent, alerts, appUsage] = await Promise.all([
            projectService.getAll(session.organizationId),
            computesPromise,
            computesPromise.then((computes) => Promise.all(computes.map(loadComputeLiveState))),
            appDeploymentService.getRecentForOrganization(session.organizationId, RECENT_DEPLOYMENTS),
            alertService.getVisible(session),
            CatchUtils.resultOrUndefined(() => monitoringService.getMonitoringForAllApps(session.organizationId)),
        ]);

        const projects = allProjects
            .filter((project) => UserGroupUtils.sessionHasReadAccessToProject(session, project.id))
            .map((project) => ({
                id: project.id,
                name: project.name,
                apps: project.apps
                    .filter((app) => UserGroupUtils.sessionHasReadAccessForApp(session, app.id))
                    .map((app) => ({
                        id: app.id,
                        name: app.name,
                        environmentId: app.environmentId,
                        environmentName:
                            project.environments.find((environment) => environment.id === app.environmentId)?.name ??
                            "Environment",
                    })),
            }));
        const appIds = new Set(projects.flatMap(({ apps }) => apps.map(({ id }) => id)));
        const openAlerts = alerts.filter(({ resolvedAt }) => !resolvedAt);

        const data: Overview["data"] = {
            isAdmin,
            projects,
            deployments: recent.filter(({ appId }) => appIds.has(appId)).map(toOverviewDeployment),
            alerts: openAlerts
                .filter(({ read }) => !read)
                .map(({ id, kind, subjectName, detail, path, appId }) => ({
                    id,
                    kind,
                    subjectName,
                    detail,
                    path,
                    appId,
                })),
            readOpenAlerts: openAlerts.filter(({ read }) => read).length,
            computes: computeResources.map((compute, index) => {
                const { servers, usageNodes } = computeLiveStates[index] ?? {};
                return {
                    ...toComputeSummary(compute, {
                        serverCount: servers?.length,
                        ...countComputeWorkloads(compute.id, allProjects),
                    }),
                    usage: toAggregatedUsage(usageNodes),
                    resilience:
                        servers && servers.length > 0 ? lowerFirst(computeResilience(servers).title) : undefined,
                    servers: usageNodes?.map(toServerUsage).sort((a, b) => a.name.localeCompare(b.name)),
                };
            }),
            busiestApps: appUsage
                ?.filter((app) => appIds.has(app.appId))
                .sort((a, b) => b.cpuUsagePercent - a.cpuUsagePercent)
                .map(({ appId, appName, projectId, projectName, environmentId, cpuUsagePercent, ramUsageBytes }) => ({
                    appId,
                    appName,
                    projectId,
                    projectName,
                    environmentId,
                    cpuUsagePercent,
                    ramUsageBytes,
                })),
        };
        return { data, computeOptions: computeResources.map(toComputeOption) };
    }
}

const overviewService = new OverviewService();
export default overviewService;
