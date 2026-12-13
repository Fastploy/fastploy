import { summarize } from "@/server/metrics/metrics-summary.utils";
import type { AppMetricsResponse } from "@/shared/model/app-metrics-api.model";
import type { AppMetricPoint } from "@/shared/model/metrics.model";
import { asJson, fakeApi, LINK, run, stackSummary, tempRepository, testContext } from "../cli-test.fixture";
import { metrics } from "./metrics";

const MB = 1024 ** 2;
const limits = { cpuCores: 0.5, memoryBytes: 512 * MB };
const point: AppMetricPoint = {
    at: Date.parse("2026-10-23T11:00:00Z"),
    cpuCores: 0.1,
    cpuCoresMax: 0.2,
    memoryBytes: 200 * MB,
    memoryBytesMax: 480 * MB,
    networkInBytesPerSecond: 1024,
    networkOutBytesPerSecond: 2048,
    replicas: 1,
    restarts: 1,
    volumeUsedBytes: 1024 ** 3,
    requestsPerSecond: 1,
    responses2xxPerSecond: 0.9,
    responses3xxPerSecond: 0,
    responses4xxPerSecond: 0.05,
    responses5xxPerSecond: 0.05,
    responseAvgSeconds: 0.05,
    responseP95Seconds: 0.25,
    rateLimitedPerSecond: 0.5,
    blockedPerSecond: 0,
};
const summary = summarize([point], 60, 60, limits);
const deployment = {
    deploymentId: "deploy-2",
    at: new Date("2026-10-23T11:30:00Z"),
    commitSha: "abc1234def",
    status: "APPLIED",
    trigger: "push",
};
const report: AppMetricsResponse = {
    appId: "app-web",
    name: "web",
    range: "1h",
    from: new Date("2026-10-23T11:00:00Z"),
    to: new Date("2026-10-23T12:00:00Z"),
    stepSeconds: 60,
    limits,
    summary,
    findings: [
        { kind: "memory", level: "warn", message: "Memory peaked at 94% of its 512 MB limit per Replica." },
        { kind: "coverage", level: "info", message: "Usage was recorded for 1 of 60 points." },
    ],
    deployments: [deployment],
    comparison: null,
    points: [{ ...point, at: new Date(point.at) }],
};

function setup(routes: Record<string, unknown> = {}) {
    const repository = tempRepository(LINK);
    const server = fakeApi({
        "GET /api/v1/environments/environment/stack": stackSummary(),
        "GET /api/v1/apps/app-web/deploy": [
            {
                deploymentId: "deploy-2",
                appId: "app-web",
                status: "DEPLOYED",
                createdAt: "2026-10-23T11:30:00Z",
                gitCommit: "abc1234def",
            },
            {
                deploymentId: "deploy-1",
                appId: "app-web",
                status: "SHUTDOWN",
                createdAt: "2026-10-22T11:30:00Z",
                gitCommit: "0000000aaa",
            },
        ],
        ...routes,
    });
    return { server, context: testContext({ cwd: repository.root, fetch: server.fetch }) };
}

describe("metrics", () => {
    it("prints a service's usage over the range, what is worth acting on, and where to look next", async () => {
        const { context, server } = setup({ "GET /api/v1/apps/app-web/metrics?range=1h": report });
        const result = await run(metrics, context);
        expect(result.text).toBe(
            [
                "web, the last 1h (1 of 60 points, 1 min each)",
                "",
                "CPU        now 0.1 cores · avg 0.1 cores · peak 0.2 cores (40% of 0.5 cores per Replica)",
                "Memory     now 200 MB · avg 200 MB · peak 480 MB (94% of 512 MB per Replica)",
                "Network    in 1 KB/s · out 2 KB/s on average",
                "Replicas   1 ready · 1 restart",
                "Requests   60/min · 60 in all · 5% 5xx · 5% 4xx",
                "Responses  95th percentile 250 ms (slowest 250 ms) · average 50 ms",
                "Refused    30 rate limited (429)",
                "Volume     1 GB used",
                "",
                "Deployments: abc1234 23 Oct 2026, 11:30 UTC (APPLIED)",
                "",
                "warn  Memory peaked at 94% of its 512 MB limit per Replica.",
                "note  Usage was recorded for 1 of 60 points.",
                "",
                "Next: fastploy logs web --since 1h",
            ].join("\n"),
        );
        // Agents get the summary and findings; the points only when they ask.
        expect(result.data).toMatchObject({ service: "web", appId: "app-web", range: "1h", findings: report.findings });
        expect(result.data).not.toHaveProperty("points");
        const withPoints = await run(metrics, context, "web", "--points");
        expect(asJson(withPoints.data)).toMatchObject({ points: [{ at: "2026-10-23T11:00:00.000Z" }] });
        expect(server.calls.filter(({ path }) => path.includes("/metrics"))).toHaveLength(2);
    });

    it("compares the hour around a Deployment it finds by commit, or the latest", async () => {
        const after = summarize(
            [
                { ...point, memoryBytes: 300 * MB },
                { ...point, memoryBytes: 300 * MB, replicas: 2 },
            ],
            300,
            12,
            limits,
        );
        const compared = {
            ...report,
            range: "24h",
            findings: [],
            deployments: [],
            comparison: {
                deployment,
                before: { from: "2026-10-23T10:30:00Z", to: "2026-10-23T11:30:00Z", summary },
                after: { from: "2026-10-23T11:30:00Z", to: "2026-10-23T12:30:00Z", summary: after },
                findings: [
                    {
                        kind: "deployment",
                        level: "info",
                        message: "No clear change after the deploy of abc1234.",
                    },
                ],
            },
        };
        const { context, server } = setup({ "GET /api/v1/apps/app-web/metrics": compared });
        const result = await run(metrics, context, "web", "--range", "24h", "--deployment", "abc1234");
        expect(server.calls.at(-1)?.path).toBe("/api/v1/apps/app-web/metrics?range=24h&deploymentId=deploy-2");
        expect(result.text).toContain(
            [
                "Around abc1234, deployed 23 Oct 2026, 11:30 UTC",
                "Before (23 Oct 2026, 10:30 UTC to 23 Oct 2026, 11:30 UTC):",
                "  CPU        now 0.1 cores · avg 0.1 cores · peak 0.2 cores (40% of 0.5 cores per Replica)",
            ].join("\n"),
        );
        expect(result.text).toContain("After (23 Oct 2026, 11:30 UTC to 23 Oct 2026, 12:30 UTC):\n  CPU");
        expect(result.text).toContain("  Memory     now 300 MB");
        expect(result.text).toContain("  Replicas   2 ready now, 1 to 2 in the range · 2 restarts");
        expect(result.text).toMatch(/note {2}No clear change after the deploy of abc1234\.$/);

        await run(metrics, context, "web", "--deployment", "latest");
        expect(server.calls.at(-1)?.path).toBe("/api/v1/apps/app-web/metrics?range=1h&deploymentId=deploy-2");
        await run(metrics, context, "web", "--deployment", "deploy-1");
        expect(server.calls.at(-1)?.path).toMatch(/deploymentId=deploy-1$/);
        await expect(run(metrics, context, "web", "--deployment", "fffffff")).rejects.toThrow(
            "web has no Deployment fffffff.",
        );
    });

    it("refuses a range it does not keep, and says so for a service never deployed", async () => {
        const { context } = setup({ "GET /api/v1/apps/app-web/deploy": [] });
        await expect(run(metrics, context, "web", "--range", "2h")).rejects.toThrow(
            "--range takes live, 1h, 6h, 24h, 7d, 30d; 2h is none of them.",
        );
        await expect(run(metrics, context, "web", "--deployment", "latest")).rejects.toThrow(
            "web has not been deployed yet.",
        );
    });

    it("says a quiet service had no requests, and prints the last 15 minutes for live", async () => {
        const quiet = summarize([{ ...point, requestsPerSecond: 0, volumeUsedBytes: null }], 60, 15, {
            cpuCores: null,
            memoryBytes: null,
        });
        const { context } = setup({
            "GET /api/v1/apps/app-web/metrics?range=live": {
                ...report,
                range: "live",
                limits: { cpuCores: null, memoryBytes: null },
                summary: quiet,
                findings: [],
                deployments: [],
            },
        });
        const { text } = await run(metrics, context, "web", "--range", "live");
        expect(text).toBe(
            [
                "web, the last 15 minutes (1 of 15 points, 1 min each)",
                "",
                "CPU        now 0.1 cores · avg 0.1 cores · peak 0.2 cores",
                "Memory     now 200 MB · avg 200 MB · peak 480 MB",
                "Network    in 1 KB/s · out 2 KB/s on average",
                "Replicas   1 ready · 1 restart",
                "Requests   none in the range",
                // None reached the App, but traffic protection refused some.
                "Refused    30 rate limited (429)",
            ].join("\n"),
        );
    });
});
