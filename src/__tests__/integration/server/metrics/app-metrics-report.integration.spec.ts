import type { MetricResolution } from "@prisma/client";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appMetricsReportService from "@/server/metrics/app-metrics-report.service";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";

const MINUTE = 60_000;
const MB = 1024 ** 2;
const NOW = Date.parse("2026-10-23T12:00:00Z");
const WHOLE_MINUTE = NOW;

describe("App metrics report", () => {
    const ctx = createPrismaTestContext("app-metrics-report");
    const db = () => ctx.getDataAccess().client;
    let appId: string;
    let organizationId: string;

    beforeEach(async () => {
        const { compute } = await createTestOrganizationAndCompute("report");
        organizationId = compute.organizationId;
        const { project, environment } = await createTestProjectAndEnvironment("report", organizationId, compute.id);
        appId = (
            await db().app.create({
                data: {
                    name: "web",
                    projectId: project.id,
                    environmentId: environment.id,
                    cpuLimit: 500,
                    memoryLimit: 512,
                },
            })
        ).id;
    });

    type Usage = { memoryBytes: number; responses5xx: number; responseP95Seconds: number; restarts?: number };

    /** One row per step from `from` to `until`, each with 60 requests a minute. */
    async function rows(resolution: MetricResolution, stepMinutes: number, from: number, until: number, usage: Usage) {
        const data = [];
        for (let at = from; at < until; at += stepMinutes * MINUTE) {
            data.push({
                appId,
                resolution,
                at: new Date(at),
                cpuCores: 0.1,
                cpuCoresMax: 0.1,
                memoryBytes: usage.memoryBytes,
                memoryBytesMax: usage.memoryBytes,
                networkInBytesPerSecond: 0,
                networkOutBytesPerSecond: 0,
                replicas: 1,
                restarts: usage.restarts ?? 0,
                requests: 60 * stepMinutes,
                responses2xx: 60 * stepMinutes - usage.responses5xx * stepMinutes,
                responses3xx: 0,
                responses4xx: 0,
                responses5xx: usage.responses5xx * stepMinutes,
                responseSecondsSum: 6 * stepMinutes,
                responseP95Seconds: usage.responseP95Seconds,
            });
        }
        await db().appMetric.createMany({ data });
    }

    const healthy: Usage = { memoryBytes: 200 * MB, responses5xx: 0, responseP95Seconds: 0.1 };
    const broken: Usage = { memoryBytes: 480 * MB, responses5xx: 6, responseP95Seconds: 0.5, restarts: 1 };

    async function deployment(createdAt: number, status = "APPLIED") {
        return (
            await db().appDeployment.create({
                data: {
                    id: crypto.randomUUID(),
                    appId,
                    status,
                    trigger: "push",
                    forceBuild: false,
                    gitCommitHash: "abc1234def5678",
                    createdAt: new Date(createdAt),
                },
            })
        ).id;
    }

    it("summarizes the range, says what to act on, and what the deploy in it changed", async () => {
        const deployedAt = WHOLE_MINUTE - 30 * MINUTE;
        await rows("MINUTE", 1, WHOLE_MINUTE - 60 * MINUTE, deployedAt, healthy);
        await rows("MINUTE", 1, deployedAt, WHOLE_MINUTE, broken);
        const deploymentId = await deployment(deployedAt);
        await deployment(deployedAt + MINUTE, "CANCELLED");

        const report = await appMetricsReportService.report(appId, "1h", undefined, NOW);

        expect(report).toMatchObject({
            name: "web",
            range: "1h",
            stepSeconds: 60,
            limits: { cpuCores: 0.5, memoryBytes: 512 * MB },
            summary: { points: 60, expectedPoints: 60, restarts: 30, requests: { total: 3600, perMinute: 60 } },
            deployments: [{ deploymentId, commitSha: "abc1234def5678", status: "APPLIED" }],
            comparison: null,
        });
        expect(report.points).toHaveLength(60);
        expect(report.points[0].at).toEqual(new Date(WHOLE_MINUTE - 60 * MINUTE));
        expect(report.findings.map(({ kind, level }) => `${level} ${kind}`)).toEqual([
            "warn memory",
            "warn restarts",
            "warn errors",
            "warn deployment",
            "warn deployment",
            "warn deployment",
            "warn deployment",
        ]);
        expect(report.findings.filter(({ kind }) => kind === "deployment").map(({ message }) => message)).toEqual([
            "After the deploy of abc1234, the 95th percentile response time went from 100 ms to 500 ms.",
            "After the deploy of abc1234, the share of requests failing with 5xx went from 0% to 10%.",
            "After the deploy of abc1234, average memory went from 200 MB to 480 MB.",
            "After the deploy of abc1234, restarts went from 0 to 30.",
        ]);
    });

    it("follows the Organization's usage Alert levels", async () => {
        await rows("MINUTE", 1, WHOLE_MINUTE - 60 * MINUTE, WHOLE_MINUTE, { ...healthy, memoryBytes: 300 * MB });
        expect((await appMetricsReportService.report(appId, "1h", undefined, NOW)).findings).toEqual([]);

        await db().usageAlertRule.create({
            data: { organizationId, kind: "APP_MEMORY_HIGH", enabled: true, threshold: 50, minutes: 5 },
        });
        const [finding] = (await appMetricsReportService.report(appId, "1h", undefined, NOW)).findings;
        expect(finding.message).toMatch(/^Memory peaked at 59% of its 512 MB limit per Replica/);
    });

    it("compares the hour before a Deployment with the hour after, at a resolution kept that long", async () => {
        const deployedAt = WHOLE_MINUTE - 3 * 60 * MINUTE;
        await rows("FIVE_MINUTES", 5, deployedAt - 60 * MINUTE, deployedAt, healthy);
        await rows("FIVE_MINUTES", 5, deployedAt, deployedAt + 60 * MINUTE, broken);
        await rows("FIVE_MINUTES", 5, deployedAt + 60 * MINUTE, WHOLE_MINUTE, healthy);
        const deploymentId = await deployment(deployedAt);

        const { comparison } = await appMetricsReportService.report(appId, "1h", deploymentId, NOW);

        expect(comparison).toMatchObject({
            deployment: { deploymentId, at: new Date(deployedAt) },
            before: {
                from: new Date(deployedAt - 60 * MINUTE),
                to: new Date(deployedAt),
                summary: { points: 12, expectedPoints: 12, memory: { avgBytes: 200 * MB } },
            },
            after: {
                from: new Date(deployedAt),
                to: new Date(deployedAt + 60 * MINUTE),
                summary: { points: 12, memory: { avgBytes: 480 * MB }, requests: { serverErrorPercent: 10 } },
            },
        });
        expect(comparison?.findings.map(({ level }) => level)).toEqual(["warn", "warn", "warn", "warn"]);
    });

    it("leaves traffic out for a database, which nobody reaches over HTTP", async () => {
        await db().app.update({ where: { id: appId }, data: { appType: "POSTGRES" } });
        await rows("MINUTE", 1, WHOLE_MINUTE - 10 * MINUTE, WHOLE_MINUTE, healthy);
        const report = await appMetricsReportService.report(appId, "1h", undefined, NOW);
        expect(report.summary.requests).toBeNull();
        expect(report.points[0]).toMatchObject({ requestsPerSecond: null, responseP95Seconds: null, cpuCores: 0.1 });
    });

    it("refuses a Deployment of another App, or one older than the history", async () => {
        await expect(appMetricsReportService.report(appId, "1h", "missing", NOW)).rejects.toBeInstanceOf(
            ApiNotFoundException,
        );
        const old = await deployment(NOW - 31 * 24 * 60 * MINUTE);
        await expect(appMetricsReportService.report(appId, "1h", old, NOW)).rejects.toThrow(
            new ServiceException(`Usage history goes back 30 days, and Deployment ${old} started before that.`),
        );
    });
});
