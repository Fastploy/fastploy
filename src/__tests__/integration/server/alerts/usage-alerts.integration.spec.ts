import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";

vi.mock("@/server/platform/notification.service", () => ({ default: { deliverAlert: vi.fn() } }));

import usageAlertService from "@/server/alerts/usage-alert.service";

const MINUTE = 60_000;
const NOW = Date.parse("2026-10-23T10:00:30Z");

describe("Usage Alerts", () => {
    const ctx = createPrismaTestContext("usage-alerts");
    const db = () => ctx.getDataAccess().client;
    let organizationId: string;
    let computeId: string;
    let nodeId: string;
    let appId: string;
    let appPathPrefix: string;

    beforeEach(async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("usage");
        organizationId = organization.id;
        computeId = compute.id;
        nodeId = (
            await db().computeNode.create({
                data: {
                    computeId,
                    name: "srv-1",
                    privateIp: "10.0.0.1",
                    networkInterface: "eth0",
                    status: "ACTIVE",
                    agentCredentialHash: crypto.randomUUID(),
                },
            })
        ).id;
        const { project, environment } = await createTestProjectAndEnvironment("usage", organizationId, computeId);
        appPathPrefix = `/${project.id}/${environment.id}`;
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

    /** Minute rows for the last `minutes` whole minutes before NOW. */
    async function serverMinutes(minutes: number, cpuCores: number, diskUsedBytes = 10) {
        for (let minute = 1; minute <= minutes; minute++) {
            await db().serverMetric.create({
                data: {
                    computeId,
                    serverName: "srv-1",
                    resolution: "MINUTE",
                    at: new Date(Math.floor(NOW / MINUTE) * MINUTE - minute * MINUTE),
                    cpuCores,
                    cpuCoresMax: cpuCores,
                    cpuCapacity: 4,
                    memoryBytes: 1,
                    memoryBytesMax: 1,
                    memoryCapacity: 100,
                    diskUsedBytes,
                    diskCapacity: 100,
                    networkInBytesPerSecond: 0,
                    networkOutBytesPerSecond: 0,
                },
            });
        }
    }

    async function appMinutes(
        minutes: number,
        overrides: {
            cpuCores?: number;
            memoryBytes?: number;
            replicas?: number;
            requests?: number;
            responses5xx?: number;
            responseP95Seconds?: number;
        },
    ) {
        for (let minute = 1; minute <= minutes; minute++) {
            await db().appMetric.create({
                data: {
                    appId,
                    resolution: "MINUTE",
                    at: new Date(Math.floor(NOW / MINUTE) * MINUTE - minute * MINUTE),
                    cpuCores: overrides.cpuCores ?? 0.1,
                    cpuCoresMax: overrides.cpuCores ?? 0.1,
                    memoryBytes: overrides.memoryBytes ?? 1,
                    memoryBytesMax: 1,
                    networkInBytesPerSecond: 0,
                    networkOutBytesPerSecond: 0,
                    replicas: overrides.replicas ?? 1,
                    restarts: 0,
                    requests: overrides.requests ?? 0,
                    responses2xx: 0,
                    responses3xx: 0,
                    responses4xx: 0,
                    responses5xx: overrides.responses5xx ?? 0,
                    responseSecondsSum: 0,
                    responseP95Seconds: overrides.responseP95Seconds ?? null,
                },
            });
        }
    }

    const openAlerts = () =>
        db().alert.findMany({
            where: { resolvedAt: null },
            select: { kind: true, subjectId: true, detail: true, path: true },
            orderBy: { kind: "asc" },
        });

    it("opens an Alert for a Server whose CPU stayed past the level for the whole window", async () => {
        await serverMinutes(10, 3.8);
        await usageAlertService.check(NOW);
        expect(await openAlerts()).toEqual([
            {
                kind: "SERVER_CPU_HIGH",
                subjectId: nodeId,
                path: `/compute/${computeId}?server=srv-1`,
                detail: expect.stringMatching(/^CPU averaged 95% \(3\.8 of 4 CPU\) over the last 10 minutes\./),
            },
        ]);
    });

    it("waits for a whole window, and resolves only once usage falls under nine tenths of the level", async () => {
        await serverMinutes(5, 3.8);
        await usageAlertService.check(NOW);
        expect(await openAlerts()).toEqual([]);

        await db().serverMetric.deleteMany();
        await serverMinutes(10, 3.8);
        await usageAlertService.check(NOW);
        await db().serverMetric.updateMany({ data: { cpuCores: 3.4 } });
        await usageAlertService.check(NOW);
        expect((await openAlerts()).map(({ kind }) => kind)).toEqual(["SERVER_CPU_HIGH"]);

        await db().serverMetric.updateMany({ data: { cpuCores: 3 } });
        await usageAlertService.check(NOW);
        expect(await openAlerts()).toEqual([]);
    });

    it("keeps an Alert open while its Compute sends no usage", async () => {
        await serverMinutes(10, 3.8);
        await usageAlertService.check(NOW);
        await db().serverMetric.deleteMany();
        await usageAlertService.check(NOW);
        expect((await openAlerts()).map(({ kind }) => kind)).toEqual(["SERVER_CPU_HIGH"]);
    });

    it("follows the Organization's own levels and windows, and closes the Alerts of a kind it turns off", async () => {
        await serverMinutes(3, 2.2, 90);
        await usageAlertService.saveRules(organizationId, [
            { kind: "SERVER_CPU_HIGH", enabled: true, threshold: 50, minutes: 3 },
            { kind: "SERVER_DISK_HIGH", enabled: true, threshold: 85, minutes: 2 },
        ]);
        await usageAlertService.check(NOW);
        expect((await openAlerts()).map(({ kind }) => kind)).toEqual(["SERVER_CPU_HIGH", "SERVER_DISK_HIGH"]);

        await usageAlertService.saveRules(organizationId, [
            { kind: "SERVER_CPU_HIGH", enabled: false, threshold: 50, minutes: 3 },
        ]);
        await usageAlertService.check(NOW);
        expect((await openAlerts()).map(({ kind }) => kind)).toEqual(["SERVER_DISK_HIGH"]);
        // Closed because it was turned off, not because anything got better: no "Resolved" message.
        const deliveries = await db().alertDelivery.findMany({ select: { event: true } });
        expect(deliveries.every(({ event }) => event === "OPENED")).toBe(true);
        expect(await usageAlertService.getRules(organizationId)).toContainEqual({
            kind: "SERVER_CPU_HIGH",
            enabled: false,
            threshold: 50,
            minutes: 3,
        });
    });

    it("judges an App against its own limits and its requests", async () => {
        await appMinutes(10, {
            memoryBytes: 500 * 1024 ** 2,
            requests: 100,
            responses5xx: 10,
            responseP95Seconds: 3,
        });
        await usageAlertService.check(NOW);
        const alerts = await openAlerts();
        expect(alerts.map(({ kind }) => kind)).toEqual(["APP_MEMORY_HIGH", "APP_SERVER_ERRORS", "APP_SLOW_RESPONSES"]);
        expect(alerts.every(({ path }) => path === `${appPathPrefix}/${appId}`)).toBe(true);
        expect(alerts[1].detail).toMatch(/^10% of its 500 requests over the last 5 minutes failed with a 5xx error\./);
        expect(alerts[2].detail).toMatch(/took up to 3 s\./);
    });

    it("compares memory with the limit of each Replica, since usage is their sum", async () => {
        await appMinutes(10, { memoryBytes: 900 * 1024 ** 2, replicas: 3 });
        await usageAlertService.check(NOW);
        expect(await openAlerts()).toEqual([]);

        await db().appMetric.deleteMany({ where: { appId } });
        await appMinutes(10, { memoryBytes: 1400 * 1024 ** 2, replicas: 3 });
        await usageAlertService.check(NOW);
        const [alert] = await openAlerts();
        expect(alert.kind).toBe("APP_MEMORY_HIGH");
        expect(alert.detail).toMatch(/^Memory averaged 91% of its 512 MB limit per Replica /);
    });

    it("words an App's CPU as its memory, against the limit of each Replica", async () => {
        await appMinutes(10, { cpuCores: 0.46 });
        await usageAlertService.check(NOW);
        expect((await openAlerts()).map(({ detail }) => detail)).toEqual([
            "CPU averaged 92% of its 0.5 CPU limit over the last 10 minutes, so it answers slower. Raise its CPU limit or add Replicas.",
        ]);

        await db().appMetric.deleteMany({ where: { appId } });
        await appMinutes(10, { cpuCores: 1.4, replicas: 3 });
        await usageAlertService.check(NOW);
        expect((await openAlerts())[0]?.detail).toMatch(/^CPU averaged 93% of its 0\.5 CPU limit per Replica over /);
    });

    it("leaves a quiet App's few failed requests alone", async () => {
        await appMinutes(5, { requests: 2, responses5xx: 2, responseP95Seconds: 9 });
        await usageAlertService.check(NOW);
        expect(await openAlerts()).toEqual([]);
    });
});
