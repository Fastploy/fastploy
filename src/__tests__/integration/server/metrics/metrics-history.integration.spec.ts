import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";

const mocks = vi.hoisted(() => ({ sample: vi.fn() }));
vi.mock("@/server/metrics/usage-sampler.service", () => ({ default: { sample: mocks.sample } }));

import type { MetricResolution } from "@prisma/client";
import metricsHistoryService, { retentionMs } from "@/server/metrics/metrics-history.service";
import type { AppUsage, ServerUsage, UsageSample } from "@/server/metrics/usage-sample.utils";

const MINUTE = 60_000;
const T0 = Date.parse("2026-10-23T10:00:00Z");

const serverUsage = (cpuCores: number): ServerUsage => ({
    cpuCores,
    cpuCapacity: 4,
    memoryBytes: 1000,
    memoryCapacity: 4000,
    diskUsedBytes: 50,
    diskCapacity: 100,
    networkInBytesPerSecond: 10,
    networkOutBytesPerSecond: 5,
});

const appUsage = (overrides: Partial<AppUsage> = {}): AppUsage => ({
    cpuCores: 0.5,
    memoryBytes: 200,
    networkInBytesPerSecond: 2,
    networkOutBytesPerSecond: 1,
    replicas: 2,
    restarts: 0,
    volumeUsedBytes: null,
    requests: 60,
    responses2xx: 54,
    responses3xx: 0,
    responses4xx: 3,
    responses5xx: 3,
    responseSecondsSum: 6,
    responseP95Seconds: 0.25,
    rateLimitedRequests: 0,
    blockedRequests: 0,
    ...overrides,
});

describe("Metrics history", () => {
    const ctx = createPrismaTestContext("metrics-history");
    const db = () => ctx.getDataAccess().client;
    let computeId: string;
    let appId: string;
    let projectId: string;

    beforeEach(async () => {
        mocks.sample.mockReset();
        const { compute } = await createTestOrganizationAndCompute("metrics");
        computeId = compute.id;
        const { project, environment } = await createTestProjectAndEnvironment(
            "metrics",
            compute.organizationId,
            compute.id,
        );
        projectId = project.id;
        appId = (await db().app.create({ data: { name: "web", projectId, environmentId: environment.id } })).id;
    });

    async function appRow(at: number, resolution: MetricResolution, overrides: Partial<AppUsage> = {}) {
        const usage = appUsage(overrides);
        await db().appMetric.create({
            data: {
                appId,
                resolution,
                at: new Date(at),
                ...usage,
                cpuCoresMax: usage.cpuCores,
                memoryBytesMax: usage.memoryBytes,
            },
        });
    }

    async function serverRow(at: number, resolution: MetricResolution, serverName: string, cpuCores: number) {
        const usage = serverUsage(cpuCores);
        await db().serverMetric.create({
            data: {
                computeId,
                serverName,
                resolution,
                at: new Date(at),
                ...usage,
                cpuCoresMax: cpuCores,
                memoryBytesMax: 1000,
            },
        });
    }

    it("records each ready Compute's usage as the minute before the sample", async () => {
        const usage: UsageSample = {
            at: T0 + 2_000,
            intervalSeconds: 60,
            servers: new Map([["srv-1", serverUsage(1.5)]]),
            apps: new Map([
                [appId, appUsage()],
                // Deleted since the sample was read.
                ["gone", appUsage()],
            ]),
            replicaCpuCores: new Map(),
            volumeUsedBytes: new Map(),
        };
        mocks.sample.mockResolvedValueOnce(usage);
        await metricsHistoryService.collect();

        expect(mocks.sample).toHaveBeenCalledWith(computeId, "history");
        expect(await db().serverMetric.findMany()).toEqual([
            expect.objectContaining({
                serverName: "srv-1",
                resolution: "MINUTE",
                at: new Date(T0 - MINUTE),
                cpuCores: 1.5,
                cpuCoresMax: 1.5,
            }),
        ]);
        expect(await db().appMetric.findMany()).toEqual([
            expect.objectContaining({ appId, at: new Date(T0 - MINUTE), requests: 60, responseP95Seconds: 0.25 }),
        ]);
    });

    it("rolls every App up when one App's counts add up past what their columns hold", async () => {
        const { environmentId } = await db().app.findUniqueOrThrow({ where: { id: appId } });
        const other = await db().app.create({ data: { name: "other", projectId, environmentId } });
        const highest = 2 ** 31 - 1;
        const most = { requests: highest, responses2xx: highest, blockedRequests: highest, responseP95Seconds: 0.5 };
        for (const minute of [0, 1]) await appRow(T0 + minute * MINUTE, "MINUTE", most);
        const usage = appUsage();
        await db().appMetric.create({
            data: {
                appId: other.id,
                resolution: "MINUTE",
                at: new Date(T0),
                ...usage,
                cpuCoresMax: usage.cpuCores,
                memoryBytesMax: usage.memoryBytes,
            },
        });

        await metricsHistoryService.rollUp(T0 + 5 * MINUTE);

        const rolled = (id: string) =>
            db().appMetric.findFirst({ where: { appId: id, resolution: "FIVE_MINUTES", at: new Date(T0) } });
        expect(await rolled(appId)).toMatchObject({
            requests: highest,
            responses2xx: highest,
            blockedRequests: highest,
        });
        expect(await rolled(other.id)).toMatchObject({ requests: 60 });
    });

    it("records nothing for a Compute without two samples, and goes on past one that fails", async () => {
        await db().compute.create({
            data: {
                organizationId: (await db().compute.findUniqueOrThrow({ where: { id: computeId } })).organizationId,
                name: "Second",
                status: "READY",
            },
        });
        mocks.sample.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("unreachable"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await metricsHistoryService.collect();
        expect(mocks.sample).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledWith(
            expect.stringMatching(/^\[Metrics\] Usage of Compute .+ not recorded$/),
            expect.any(Error),
        );
        expect(await db().serverMetric.count()).toBe(0);
        warn.mockRestore();
    });

    it("rolls whole intervals up into the next resolution: averages, peaks, sums and a weighted 95th percentile", async () => {
        for (let minute = 0; minute < 10; minute++) {
            await appRow(T0 + minute * MINUTE, "MINUTE", {
                cpuCores: minute < 5 ? 0.2 : 0.4,
                restarts: minute === 1 ? 2 : 0,
                requests: minute === 0 ? 0 : 10,
                responseP95Seconds: minute === 0 ? null : minute < 5 ? 0.1 : 0.3,
                volumeUsedBytes: minute === 3 ? 900 : null,
            });
            await serverRow(T0 + minute * MINUTE, "MINUTE", "srv-1", minute);
        }
        // The current, unfinished interval is not rolled up yet.
        await metricsHistoryService.rollUp(T0 + 10 * MINUTE + 30_000);

        const rolled = await db().appMetric.findMany({ where: { resolution: "FIVE_MINUTES" }, orderBy: { at: "asc" } });
        expect(rolled.map(({ at }) => at)).toEqual([new Date(T0), new Date(T0 + 5 * MINUTE)]);
        expect(rolled[0]).toMatchObject({ cpuCores: 0.2, restarts: 2, requests: 40, volumeUsedBytes: 900 });
        expect(rolled[0].responseP95Seconds).toBeCloseTo(0.1);
        expect(rolled[1]).toMatchObject({ requests: 50, volumeUsedBytes: null });
        expect(rolled[1].cpuCores).toBeCloseTo(0.4);
        const servers = await db().serverMetric.findMany({
            where: { resolution: "FIVE_MINUTES" },
            orderBy: { at: "asc" },
        });
        expect(servers.map(({ cpuCores, cpuCoresMax }) => [cpuCores, cpuCoresMax])).toEqual([
            [2, 4],
            [7, 9],
        ]);

        // A late row is picked up by the next run, which replaces the interval.
        await db().appMetric.update({
            where: { appId_resolution_at: { appId, resolution: "MINUTE", at: new Date(T0 + 9 * MINUTE) } },
            data: { requests: 60 },
        });
        await metricsHistoryService.rollUp(T0 + 10 * MINUTE + 30_000);
        expect(
            (
                await db().appMetric.findUniqueOrThrow({
                    where: {
                        appId_resolution_at: { appId, resolution: "FIVE_MINUTES", at: new Date(T0 + 5 * MINUTE) },
                    },
                })
            ).requests,
        ).toBe(100);
    });

    it("deletes rows past their resolution's retention", async () => {
        const now = T0 + 40 * 24 * 60 * MINUTE;
        await appRow(now - retentionMs("MINUTE") - MINUTE, "MINUTE");
        await appRow(now - 30 * MINUTE, "MINUTE");
        await appRow(now - 2 * 24 * 60 * MINUTE, "HOUR");
        await serverRow(now - retentionMs("SIX_HOURS") - MINUTE, "SIX_HOURS", "srv-1", 1);
        await metricsHistoryService.prune(now);
        expect((await db().appMetric.findMany({ orderBy: { at: "asc" } })).map(({ at }) => at.getTime())).toEqual([
            now - 2 * 24 * 60 * MINUTE,
            now - 30 * MINUTE,
        ]);
        expect(await db().serverMetric.count()).toBe(0);
    });

    it("reads Servers summed per point, or one Server, at the range's resolution", async () => {
        const now = T0 + 30 * MINUTE;
        await serverRow(now - 10 * MINUTE, "MINUTE", "srv-1", 1);
        await serverRow(now - 10 * MINUTE, "MINUTE", "srv-2", 2);
        await serverRow(now - 9 * MINUTE, "MINUTE", "srv-1", 1);
        // Outside the range, and of another resolution.
        await serverRow(now - 2 * 60 * MINUTE, "MINUTE", "srv-1", 5);
        await serverRow(now - 10 * MINUTE, "FIVE_MINUTES", "srv-1", 5);

        const all = await metricsHistoryService.serverSeries([computeId], "1h", undefined, now);
        expect(all.map(({ at, cpuCores, cpuCapacity }) => [at, cpuCores, cpuCapacity])).toEqual([
            [now - 10 * MINUTE, 3, 8],
            [now - 9 * MINUTE, 1, 4],
        ]);
        const one = await metricsHistoryService.serverSeries([computeId], "1h", "srv-2", now);
        expect(one.map(({ cpuCores }) => cpuCores)).toEqual([2]);
        expect(await metricsHistoryService.serverSeries([], "1h", undefined, now)).toEqual([]);
    });

    it("reads an App's requests per second and average response time", async () => {
        const now = T0 + 30 * MINUTE;
        await appRow(now - 5 * MINUTE, "MINUTE");
        await appRow(now - 4 * MINUTE, "MINUTE", { requests: 0, responseSecondsSum: 0, responseP95Seconds: null });
        await appRow(now - 3 * MINUTE, "MINUTE", {
            requests: null,
            responses2xx: null,
            responses3xx: null,
            responses4xx: null,
            responses5xx: null,
            responseSecondsSum: null,
            responseP95Seconds: null,
        });
        const [busy, idle, unread] = await metricsHistoryService.appSeries(appId, "1h", now);
        expect(busy).toMatchObject({
            at: now - 5 * MINUTE,
            cpuCores: 0.5,
            requestsPerSecond: 1,
            responses5xxPerSecond: 0.05,
            responseAvgSeconds: 0.1,
            responseP95Seconds: 0.25,
        });
        expect(idle).toMatchObject({ requestsPerSecond: 0, responseAvgSeconds: null, responseP95Seconds: null });
        expect(unread).toMatchObject({
            requestsPerSecond: null,
            responses2xxPerSecond: null,
            responseAvgSeconds: null,
        });
    });

    it("marks the App's Deployments in the range, failed and rolling out ones too, but not cancelled ones", async () => {
        const now = Date.now();
        const deployment = (status: string, createdAt: number, gitCommitHash?: string) =>
            db().appDeployment.create({
                data: {
                    id: crypto.randomUUID(),
                    appId,
                    status,
                    trigger: "push",
                    forceBuild: false,
                    gitCommitHash,
                    createdAt: new Date(createdAt),
                },
            });
        await deployment("APPLIED", now - 10 * MINUTE, "0123456789abcdef");
        await deployment("ERROR", now - 5 * MINUTE);
        await deployment("CANCELLED", now - 4 * MINUTE);
        await deployment("DEPLOYING", now - 2 * MINUTE);
        await deployment("APPLIED", now - 3 * 60 * MINUTE);
        expect(await metricsHistoryService.deploymentMarkers(appId, "1h", now)).toEqual([
            { at: now - 10 * MINUTE, label: "Deployed 0123456", result: "succeeded" },
            { at: now - 5 * MINUTE, label: "Deployed (push)", result: "failed" },
            { at: now - 2 * MINUTE, label: "Deployed (push)", result: "deploying" },
        ]);
    });

    it("marks the Deployments on a Compute with their App, for that Compute's Servers' charts", async () => {
        const now = Date.now();
        const deployment = (status: string, createdAt: number, gitCommitHash?: string) =>
            db().appDeployment.create({
                data: {
                    id: crypto.randomUUID(),
                    appId,
                    status,
                    trigger: "push",
                    forceBuild: false,
                    gitCommitHash,
                    createdAt: new Date(createdAt),
                },
            });
        await deployment("APPLIED", now - 10 * MINUTE, "0123456789abcdef");
        await deployment("ERROR", now - 5 * MINUTE);
        await deployment("CANCELLED", now - 4 * MINUTE);
        await deployment("APPLIED", now - 3 * 60 * MINUTE);
        expect(await metricsHistoryService.computeDeploymentMarkers([computeId], "1h", { now })).toEqual([
            { appId, at: now - 10 * MINUTE, label: "web deployed 0123456", result: "succeeded" },
            { appId, at: now - 5 * MINUTE, label: "web deployed", result: "failed" },
        ]);
        expect(await metricsHistoryService.computeDeploymentMarkers([crypto.randomUUID()], "1h", { now })).toEqual([]);
        expect(await metricsHistoryService.computeDeploymentMarkers([], "1h", { now })).toEqual([]);
    });

    it("marks only the newest 100 Deployments on a Compute, oldest first, however many the range holds", async () => {
        const now = Date.now();
        await db().appDeployment.createMany({
            data: Array.from({ length: 130 }, (_, index) => ({
                id: crypto.randomUUID(),
                appId,
                status: "APPLIED",
                trigger: "push",
                forceBuild: false,
                createdAt: new Date(now - (index + 1) * MINUTE * 60),
            })),
        });
        const markers = await metricsHistoryService.computeDeploymentMarkers([computeId], "30d", { now });
        expect(markers).toHaveLength(100);
        expect(markers[0]?.at).toBe(now - 100 * MINUTE * 60);
        expect(markers.at(-1)?.at).toBe(now - MINUTE * 60);
    });

    it("spends the cap only on the Apps given, so another App's many Deployments never hide them", async () => {
        const now = Date.now();
        await db().appDeployment.createMany({
            data: Array.from({ length: 3 }, (_, index) => ({
                id: crypto.randomUUID(),
                appId,
                status: "APPLIED",
                trigger: "push",
                forceBuild: false,
                createdAt: new Date(now - (index + 1) * MINUTE),
            })),
        });
        expect(
            await metricsHistoryService.computeDeploymentMarkers([computeId], "1h", { appIds: [appId], now }),
        ).toHaveLength(3);
        expect(
            await metricsHistoryService.computeDeploymentMarkers([computeId], "1h", {
                appIds: [crypto.randomUUID()],
                now,
            }),
        ).toEqual([]);
        expect(await metricsHistoryService.computeDeploymentMarkers([computeId], "1h", { appIds: [], now })).toEqual(
            [],
        );
    });
});
