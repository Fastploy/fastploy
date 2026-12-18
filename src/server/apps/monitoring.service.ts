import type { AppMonitoringUsageModel } from "@/shared/model/app-monitoring-usage.model";
import type { ReplicaResourceInfoModel } from "@/shared/model/replica-resource-info.model";
import dataAccess from "../adapters/db.client";
import computeEntityService from "../compute/compute.service";
import computeService from "../compute/compute-server.service";
import type { AppUsage } from "../metrics/usage-sample.utils";
import usageSamplerService from "../metrics/usage-sampler.service";
import projectService from "../projects/project.service";

function compareAppNames(a: { projectName: string; appName: string }, b: { projectName: string; appName: string }) {
    if (a.projectName === b.projectName) return a.appName.localeCompare(b.appName);
    return a.projectName.localeCompare(b.projectName);
}

function percentOf(used: number, capacity: number) {
    return capacity > 0 ? (used / capacity) * 100 : 0;
}

/** Percentages are of the Compute's Servers' CPU cores and memory, from their latest hello. */
class MonitorService {
    async getMonitoringForAllApps(organizationId: string) {
        const [projects, computeResources] = await Promise.all([
            projectService.getAll(organizationId),
            dataAccess.client.compute.findMany({
                where: { organizationId },
                select: { id: true, name: true, status: true },
            }),
        ]);
        const computeNames = new Map(computeResources.map(({ id, name }) => [id, name]));
        const appsWithEnvironment = projects.flatMap((project) =>
            project.apps.flatMap((app) => {
                const environment = project.environments.find(({ id }) => id === app.environmentId);
                return environment ? [{ project, app, environment }] : [];
            }),
        );
        const computeUsage = new Map(
            await Promise.all(
                [...new Set(appsWithEnvironment.map(({ environment }) => environment.computeId))].map(
                    async (computeId) => [computeId, await this.computeUsage(computeId)] as const,
                ),
            ),
        );
        const appStats: AppMonitoringUsageModel[] = [];
        for (const { project, app, environment } of appsWithEnvironment) {
            const usage = computeUsage.get(environment.computeId);
            if (!usage) continue;
            const appUsage = usage.apps.get(app.id);
            const cpuUsage = appUsage?.cpuCores ?? 0;
            appStats.push({
                computeId: environment.computeId,
                computeName: computeNames.get(environment.computeId) ?? "Compute",
                projectId: project.id,
                projectName: project.name,
                environmentId: environment.id,
                environmentName: environment.name,
                appName: app.name,
                appId: app.id,
                measured: appUsage !== undefined,
                cpuUsage,
                cpuUsagePercent: percentOf(cpuUsage, usage.capacity.cpu),
                ramUsageBytes: appUsage?.memoryBytes ?? 0,
                currentReplicas: appUsage?.replicas ?? 0,
                replicas: app.replicas,
                autoscalingEnabled: app.autoscalingEnabled,
                autoscalingMinReplicas: app.autoscalingMinReplicas,
                autoscalingMaxReplicas: app.autoscalingMaxReplicas,
            });
        }
        appStats.sort(compareAppNames);
        return appStats;
    }

    async getMonitoringForApp(environmentId: string, appId: string): Promise<ReplicaResourceInfoModel> {
        const compute = await computeEntityService.getComputeForEnvironment(environmentId);
        const usage = await this.computeUsage(compute.id);
        const app: Pick<AppUsage, "cpuCores" | "memoryBytes"> = usage?.apps.get(appId) ?? {
            cpuCores: 0,
            memoryBytes: 0,
        };
        return {
            cpuPercent: percentOf(app.cpuCores, usage?.capacity.cpu ?? 0),
            cpuAbsolutCores: app.cpuCores,
            ramPercent: percentOf(app.memoryBytes, usage?.capacity.memoryBytes ?? 0),
            ramAbsolutBytes: app.memoryBytes,
        };
    }

    private async computeUsage(computeId: string) {
        const [usage, servers] = await Promise.all([
            usageSamplerService.live(computeId),
            computeService.getServerInfo(computeId),
        ]);
        if (!usage) return undefined;
        const capacity = servers.reduce(
            (total, server) => ({
                cpu: total.cpu + (server.cpuMillis ?? 0) / 1000,
                memoryBytes: total.memoryBytes + (server.memoryBytes ?? 0),
            }),
            { cpu: 0, memoryBytes: 0 },
        );
        return { apps: usage.apps, capacity };
    }
}
const monitoringService = new MonitorService();
export default monitoringService;
