const mocks = vi.hoisted(() => ({
    findMany: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
    assertMovable: vi.fn(),
    relocate: vi.fn(),
    assertRemovable: vi.fn(),
    changed: vi.fn(),
    publish: vi.fn(),
    live: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: mocks.transaction,
            computeNode: {
                findMany: mocks.findMany,
                findFirst: mocks.findFirst,
                count: mocks.count,
                update: mocks.update,
            },
        },
    },
}));
vi.mock("../metrics/usage-sampler.service", () => ({ default: { live: mocks.live } }));
vi.mock("../runtime/drain.service", () => ({
    default: { assertMovable: mocks.assertMovable, relocate: mocks.relocate, assertRemovable: mocks.assertRemovable },
}));
vi.mock("../runtime/endpoints.port", () => ({ default: { changed: mocks.changed } }));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));

import { withLease } from "../utils/lease.utils";
import computeServerService from "./compute-server.service";

const NOW = new Date("2026-12-07T12:00:00Z");

const row = (name: string, patch: Record<string, unknown> = {}) => ({
    id: `id-${name}`,
    name,
    roles: ["general", "ingress"],
    schedulable: true,
    architecture: "amd64",
    cpuMillis: 4000,
    memoryBytes: BigInt(8_000_000_000),
    osVersion: "ubuntu 26.04",
    kernelVersion: "7.0.0-14-generic",
    containerdVersion: "2.2.0",
    entranceAddress: "203.0.113.7",
    observedPublicIpv4: "198.51.100.1",
    status: "ACTIVE",
    lastSeenAt: NOW,
    lostAt: null,
    agentSessions: [{ id: "session" }],
    eventCursor: {
        heartbeatAt: NOW,
        runtimeHealthy: true,
        memoryPressure: false,
        diskPressure: false,
        pidPressure: false,
    },
    securityAppliedAt: NOW,
    securityFailedAt: null,
    securityApplyError: null,
    securityReport: null,
    compute: { securityPolicy: null },
    ...patch,
});

describe("compute-server.service", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.update.mockResolvedValue({});
        mocks.findMany.mockResolvedValue([]);
        mocks.relocate.mockResolvedValue([]);
        mocks.assertRemovable.mockResolvedValue(undefined);
        mocks.assertMovable.mockResolvedValue(undefined);
        mocks.changed.mockResolvedValue([]);
    });

    afterEach(() => vi.restoreAllMocks());

    it("offers to forget no Server while every one of several is offline, an outage rather than a loss", async () => {
        vi.spyOn(process, "uptime").mockReturnValue(3600);
        const quiet = { agentSessions: [], eventCursor: null, lastSeenAt: new Date(NOW.getTime() - 6 * 60_000) };
        mocks.findMany.mockResolvedValue([row("a", quiet), row("b", quiet)]);

        const servers = await computeServerService.getServerInfo("compute-1", NOW);

        expect(servers.map(({ forgettable }) => forgettable)).toEqual([false, false]);
    });

    it("reads each Server from its row, its latest hello and its latest heartbeat, without asking the Server", async () => {
        vi.spyOn(process, "uptime").mockReturnValue(3600);
        mocks.findMany.mockResolvedValue([
            row("a"),
            row("b", {
                roles: ["ingress", "build"],
                schedulable: false,
                cpuMillis: null,
                memoryBytes: null,
                containerdVersion: null,
                entranceAddress: null,
                lostAt: new Date(NOW.getTime() - 15_000),
                agentSessions: [],
                eventCursor: {
                    heartbeatAt: new Date(NOW.getTime() - 60_000),
                    runtimeHealthy: false,
                    memoryPressure: true,
                    diskPressure: false,
                    pidPressure: true,
                },
            }),
            row("c", {
                agentSessions: [],
                eventCursor: null,
                roles: ["something-else"],
                securityFailedAt: NOW,
                securityApplyError: "firewall: refused",
            }),
            row("d", { agentSessions: [], eventCursor: null, lastSeenAt: new Date(NOW.getTime() - 6 * 60_000) }),
        ]);

        const servers = await computeServerService.getServerInfo("compute-1", NOW);

        expect(mocks.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { computeId: "compute-1", status: { notIn: ["ENROLLING", "CLEANED"] }, cleanupTask: null },
                orderBy: { name: "asc" },
            }),
        );
        expect(servers).toEqual([
            {
                name: "a",
                connected: true,
                lost: false,
                forgettable: false,
                os: "ubuntu 26.04",
                architecture: "amd64",
                cpuMillis: 4000,
                memoryBytes: 8_000_000_000,
                ip: "203.0.113.7",
                kernelVersion: "7.0.0-14-generic",
                containerdVersion: "2.2.0",
                runtimeHealthy: true,
                memoryOk: true,
                diskOk: true,
                pidOk: true,
                firewallOk: true,
                schedulable: true,
                roles: ["general", "ingress"],
            },
            expect.objectContaining({
                name: "b",
                connected: false,
                lost: true,
                forgettable: true,
                cpuMillis: null,
                memoryBytes: null,
                ip: "198.51.100.1",
                containerdVersion: null,
                runtimeHealthy: false,
                memoryOk: false,
                pidOk: false,
                schedulable: false,
                roles: ["build", "ingress"],
            }),
            expect.objectContaining({
                name: "c",
                connected: false,
                forgettable: false,
                runtimeHealthy: null,
                firewallOk: false,
                roles: [],
            }),
            expect.objectContaining({ name: "d", connected: false, lost: false, forgettable: true }),
        ]);
    });

    it("counts a Compute's Servers from its rows, for the Compute list", async () => {
        mocks.count.mockResolvedValue(3);

        await expect(computeServerService.countServers("compute-1")).resolves.toBe(3);

        expect(mocks.count).toHaveBeenCalledWith({
            where: { computeId: "compute-1", status: { notIn: ["ENROLLING", "CLEANED"] }, cleanupTask: null },
        });
    });

    it("runs a change to a Compute's Servers under that Compute's lease, with no transaction open", async () => {
        const change = vi.fn().mockResolvedValue("changed");

        await expect(computeServerService.withServerChangeLock("compute-1", change)).resolves.toBe("changed");

        expect(withLease).toHaveBeenCalledWith("fastploy:compute-servers:compute-1", change);
        expect(change).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), fenced: expect.any(Function) });
        expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("has no usage while the Compute's Agents cannot be read", async () => {
        mocks.live.mockResolvedValue(undefined);
        await expect(computeServerService.getServerResourceUsage("compute-1")).resolves.toEqual([]);
        expect(mocks.live).toHaveBeenCalledWith("compute-1");
    });

    it("reports each Server's live usage against its CPU and memory from its facts, by name", async () => {
        const server = (cpuCores: number) => ({
            cpuCores,
            cpuCapacity: 4,
            memoryBytes: 2 * 1024 ** 3,
            memoryCapacity: 8 * 1024 ** 3,
            diskUsedBytes: 30,
            diskCapacity: 100,
            networkInBytesPerSecond: 0,
            networkOutBytesPerSecond: 0,
        });
        mocks.live.mockResolvedValue({
            servers: new Map([
                ["srv-b", server(1)],
                ["srv-a", server(0.5)],
            ]),
        });

        await expect(computeServerService.getServerResourceUsage("compute-1")).resolves.toEqual([
            {
                name: "srv-a",
                cpuUsage: 0.5,
                cpuCapacity: 4,
                ramUsage: 2 * 1024 ** 3,
                ramCapacity: 8 * 1024 ** 3,
                diskUsageAbsolut: 30,
                diskUsageCapacity: 100,
            },
            expect.objectContaining({ name: "srv-b", cpuUsage: 1 }),
        ]);
    });

    describe("Server roles", () => {
        const compute = (roles: string[], ...others: string[][]) => {
            mocks.findFirst.mockResolvedValue({ id: "id-b", roles });
            mocks.findMany.mockResolvedValue(others.map((otherRoles) => ({ roles: otherRoles })));
        };

        it("records the roles on the Server's row, then starts moving what may no longer run there", async () => {
            compute(["general", "ingress"], ["general", "ingress"]);

            await computeServerService.setServerRoles("compute-1", "b", ["build"]);

            expect(mocks.findMany).toHaveBeenCalledWith({
                where: {
                    computeId: "compute-1",
                    id: { not: "id-b" },
                    status: { notIn: ["DECOMMISSIONING", "CLEANED", "ERROR"] },
                },
                select: { roles: true },
            });
            expect(mocks.assertMovable).toHaveBeenCalledWith("id-b", "b", { apps: true, databases: false });
            expect(mocks.update).toHaveBeenCalledWith({ where: { id: "id-b" }, data: { roles: ["build"] } });
            expect(mocks.relocate).toHaveBeenCalledWith("compute-1");
            expect(mocks.publish).toHaveBeenCalledWith({ topic: "compute", id: "compute-1" });
        });

        it("checks only Apps keeping the visitor's address when a Server gives up Web traffic alone", async () => {
            compute(["general", "ingress"], ["general", "ingress"]);

            await computeServerService.setServerRoles("compute-1", "b", ["general"]);

            expect(mocks.assertMovable).toHaveBeenCalledWith("id-b", "b", {
                apps: true,
                databases: true,
                entranceOnly: true,
            });
            expect(mocks.update).toHaveBeenCalledWith({ where: { id: "id-b" }, data: { roles: ["general"] } });
        });

        it("moves nothing for a Server that only gains a role", async () => {
            compute(["general"], ["general", "ingress"]);

            await computeServerService.setServerRoles("compute-1", "b", ["general", "ingress"]);

            expect(mocks.assertMovable).not.toHaveBeenCalled();
            expect(mocks.update).toHaveBeenCalledWith({
                where: { id: "id-b" },
                data: { roles: ["general", "ingress"] },
            });
        });

        it.each([
            [["ingress"], [["build", "ingress"]], "Keep at least one Server with the Apps role."],
            [["general"], [["general"]], "Keep at least one Server with the Web traffic role."],
        ])("keeps Apps and Web traffic on a Server that stays: %j", async (roles, others, message) => {
            compute(["general", "ingress"], ...others);

            await expect(computeServerService.setServerRoles("compute-1", "b", roles as never)).rejects.toThrow(
                message,
            );
            expect(mocks.update).not.toHaveBeenCalled();
        });

        it("refuses while an App keeps its data on the Server, changing nothing", async () => {
            compute(["general", "ingress"], ["general", "ingress"]);
            mocks.assertMovable.mockRejectedValue(new Error("db keeps its data on b, so it can't move."));

            await expect(computeServerService.setServerRoles("compute-1", "b", ["ingress"])).rejects.toThrow(
                "db keeps its data on b",
            );
            expect(mocks.update).not.toHaveBeenCalled();
            expect(mocks.relocate).not.toHaveBeenCalled();
        });

        it("keeps the new roles when the moves could not start, which the worker's loop starts later", async () => {
            compute(["general", "ingress"], ["general", "ingress"]);
            mocks.relocate.mockRejectedValue(new Error("database unavailable"));
            vi.spyOn(console, "error").mockImplementation(() => undefined);

            await expect(computeServerService.setServerRoles("compute-1", "b", ["ingress"])).resolves.toBeUndefined();
            expect(mocks.update).toHaveBeenCalled();
        });

        it("refuses a Server outside the Compute", async () => {
            mocks.findFirst.mockResolvedValue(null);

            await expect(computeServerService.setServerRoles("compute-1", "z", ["general"])).rejects.toThrow(
                "Server z is not part of this Compute.",
            );
        });

        it("refuses to remove the last Apps Server, or one an App keeps its data on", async () => {
            compute(["general", "ingress"], ["ingress"]);
            await expect(computeServerService.assertAppsCanLeave("org-1", "compute-1", "b")).rejects.toThrow(
                "Keep at least one Server with the Apps role.",
            );

            compute(["build"], ["general", "ingress"]);
            await expect(computeServerService.assertAppsCanLeave("org-1", "compute-1", "b")).resolves.toBeUndefined();
            expect(mocks.assertRemovable).toHaveBeenCalledWith("org-1", "id-b", "b");
        });
    });

    it("takes a restarting Server's Replicas out of every endpoint and waits for the entrances, then puts them back", async () => {
        const where = { computeId_name: { computeId: "compute-1", name: "b" } };

        await computeServerService.withdrawEndpoints("compute-1", "b");
        expect(mocks.update.mock.calls.map(([call]) => call)).toEqual([
            { where, data: { schedulable: false } },
            { where, data: { endpointsWithdrawnAt: expect.any(Date) } },
        ]);
        expect(mocks.changed).toHaveBeenCalledWith("compute-1");

        mocks.update.mockClear();
        mocks.changed.mockResolvedValue(["c"]);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await computeServerService.restoreEndpoints("compute-1", "b");
        expect(mocks.update.mock.calls.map(([call]) => call)).toEqual([
            { where, data: { endpointsWithdrawnAt: null } },
            { where, data: { schedulable: true } },
        ]);
        expect(console.warn).toHaveBeenCalledWith("[Compute] c applied b's endpoints late.");
    });
});
