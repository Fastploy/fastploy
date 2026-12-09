import type { MetricResolution } from "@prisma/client";
import type { AppMetricsResponse, MetricDeployment } from "@/shared/model/app-metrics-api.model";
import { type AppMetricPoint, METRIC_RANGES, type MetricRange, RESOLUTION_MS } from "@/shared/model/metrics.model";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import { MIN_REQUESTS } from "@/shared/model/usage-alert.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import dataAccess from "../adapters/db.client";
import usageAlertService from "../alerts/usage-alert.service";
import metricsHistoryService, { retentionMs } from "./metrics-history.service";
import {
    deploymentChanges,
    type FindingLevels,
    findings,
    type ReplicaLimits,
    summarize,
} from "./metrics-summary.utils";

const HOUR = 3_600_000;
/** Finest first: a comparison reads the finest resolution that still holds the hour before the Deployment. */
const RESOLUTIONS: MetricResolution[] = ["MINUTE", "FIVE_MINUTES", "FIFTEEN_MINUTES", "HOUR", "SIX_HOURS"];
/** Points each side of a Deployment needs before the range's own comparison means anything. */
const MIN_SIDE_POINTS = 3;

type Judging = { limits: ReplicaLimits; levels: FindingLevels; web: boolean };

const NO_TRAFFIC = {
    requestsPerSecond: null,
    responses2xxPerSecond: null,
    responses3xxPerSecond: null,
    responses4xxPerSecond: null,
    responses5xxPerSecond: null,
    responseAvgSeconds: null,
    responseP95Seconds: null,
    rateLimitedPerSecond: null,
    blockedPerSecond: null,
};

/** A database's request figures are always none, so they are left out, as its charts leave them out. */
async function readPoints(appId: string, resolution: MetricResolution, web: boolean, from: Date, until?: Date) {
    const points = await metricsHistoryService.appWindow(appId, resolution, from, until);
    return web ? points : points.map((point) => ({ ...point, ...NO_TRAFFIC }));
}

type Deployment = Awaited<ReturnType<typeof metricsHistoryService.appDeployments>>[number];

function toDeployment({ id, createdAt, status, gitCommitHash, trigger }: Deployment): MetricDeployment {
    return { deploymentId: id, at: createdAt, commitSha: gitCommitHash, status, trigger };
}

function deploymentLabel({ commitSha, deploymentId }: MetricDeployment) {
    return commitSha ? `the deploy of ${commitSha.slice(0, 7)}` : `Deployment ${deploymentId}`;
}

async function findingLevels(organizationId: string): Promise<FindingLevels> {
    const rules = new Map(
        (await usageAlertService.getRules(organizationId)).map((rule) => [rule.kind, rule.threshold]),
    );
    return {
        cpuPercent: rules.get("APP_CPU_HIGH") ?? 90,
        memoryPercent: rules.get("APP_MEMORY_HIGH") ?? 90,
        serverErrorPercent: rules.get("APP_SERVER_ERRORS") ?? 5,
        p95Seconds: rules.get("APP_SLOW_RESPONSES") ?? 2,
        minRequests: MIN_REQUESTS,
    };
}

/** Reads only stored rows, so even 30 days is about 120 points. */
class AppMetricsReportService {
    async report(
        appId: string,
        range: MetricRange,
        deploymentId?: string,
        now = Date.now(),
    ): Promise<AppMetricsResponse> {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: {
                name: true,
                appType: true,
                replicas: true,
                cpuLimit: true,
                memoryLimit: true,
                project: { select: { organizationId: true } },
            },
        });
        const { resolution, ms } = METRIC_RANGES[range];
        const from = new Date(now - ms);
        const step = RESOLUTION_MS[resolution];
        const limits: ReplicaLimits = {
            cpuCores: app.cpuLimit ? app.cpuLimit / 1000 : null,
            memoryBytes: app.memoryLimit ? SizeConverter.fromMegabytesToBytes(app.memoryLimit) : null,
        };
        const web = app.appType === "APP";
        const [points, deployments, levels] = await Promise.all([
            readPoints(appId, resolution, web, from),
            metricsHistoryService.appDeployments(appId, from),
            findingLevels(app.project.organizationId),
        ]);
        const summary = summarize(points, step / 1000, Math.round(ms / step), limits);
        const inRange = deployments.map(toDeployment);
        return {
            appId,
            name: app.name,
            range,
            from,
            to: new Date(now),
            stepSeconds: step / 1000,
            limits,
            summary,
            findings: [
                ...findings(summary, limits, levels, app.replicas),
                ...latestDeploymentChanges(points, inRange.at(-1), step, limits, levels),
            ],
            deployments: inRange,
            comparison: deploymentId ? await this.compare(appId, deploymentId, { limits, levels, web }, now) : null,
            points: points.map((point) => ({ ...point, at: new Date(point.at) })),
        };
    }

    /** At the finest resolution kept that long. */
    private async compare(
        appId: string,
        deploymentId: string,
        { limits, levels, web }: Judging,
        now: number,
    ): Promise<AppMetricsResponse["comparison"]> {
        const found = await dataAccess.client.appDeployment.findFirst({
            where: { id: deploymentId, appId },
            select: { id: true, createdAt: true, status: true, gitCommitHash: true, trigger: true },
        });
        if (!found) throw new ApiNotFoundException();
        const deployment = toDeployment(found);
        const at = deployment.at.getTime();
        const resolution = RESOLUTIONS.find((candidate) => now - retentionMs(candidate) <= at - HOUR);
        if (!resolution)
            throw new ServiceException(
                `Usage history goes back 30 days, and Deployment ${deploymentId} started before that.`,
            );
        const step = RESOLUTION_MS[resolution];
        const before = { from: new Date(at - HOUR), to: deployment.at };
        const after = { from: deployment.at, to: new Date(Math.min(at + HOUR, now)) };
        const [beforePoints, afterPoints] = await Promise.all([
            readPoints(appId, resolution, web, before.from, before.to),
            readPoints(appId, resolution, web, after.from, after.to),
        ]);
        const side = (points: AppMetricPoint[], window: { from: Date; to: Date }) => ({
            ...window,
            summary: summarize(
                points,
                step / 1000,
                Math.round((window.to.getTime() - window.from.getTime()) / step),
                limits,
            ),
        });
        const beforeSide = side(beforePoints, before);
        const afterSide = side(afterPoints, after);
        return {
            deployment,
            before: beforeSide,
            after: afterSide,
            findings: deploymentChanges(beforeSide.summary, afterSide.summary, deploymentLabel(deployment), levels),
        };
    }
}

function latestDeploymentChanges(
    points: AppMetricPoint[],
    deployment: MetricDeployment | undefined,
    step: number,
    limits: ReplicaLimits,
    levels: FindingLevels,
) {
    if (!deployment) return [];
    const at = deployment.at.getTime();
    const after = points.filter((point) => point.at >= at);
    // As many points before as after, so a long range does not weigh a month against an hour.
    const before = points.filter((point) => point.at + step <= at).slice(-after.length);
    if (before.length < MIN_SIDE_POINTS || after.length < MIN_SIDE_POINTS) return [];
    const seconds = step / 1000;
    return deploymentChanges(
        summarize(before, seconds, before.length, limits),
        summarize(after, seconds, after.length, limits),
        deploymentLabel(deployment),
        levels,
    ).filter(({ level }) => level === "warn");
}

const appMetricsReportService = new AppMetricsReportService();
export default appMetricsReportService;
