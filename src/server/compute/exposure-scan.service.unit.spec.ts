import { createServer, type Server } from "node:net";
import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";

const mocks = vi.hoisted(() => ({
    nodeFindMany: vi.fn(),
    exposureFindMany: vi.fn(),
    reportFindUnique: vi.fn(),
    scanUpsert: vi.fn(),
    intendedTcpPorts: vi.fn(async () => [] as [number, number][]),
    servedTcpPorts: vi.fn(async () => [] as [number, number][]),
    nodeFindUnique: vi.fn(),
    desiredStateFor: vi.fn(),
}));
vi.mock("./server-security.service", () => ({
    default: { intendedTcpPorts: mocks.intendedTcpPorts, servedTcpPorts: mocks.servedTcpPorts },
}));
vi.mock("./security-policy.service", () => ({ default: { desiredStateFor: mocks.desiredStateFor } }));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            computeNode: { findMany: mocks.nodeFindMany, findUnique: mocks.nodeFindUnique },
            appPublicPort: { findMany: mocks.exposureFindMany },
            serverSecurityReport: { findUnique: mocks.reportFindUnique },
            serverExposureScan: { upsert: mocks.scanUpsert },
        },
    },
}));

import exposureScanService, {
    COMMON_TCP_PORTS,
    probePort,
    probePorts,
    SCAN_INTERVAL_MS,
} from "./exposure-scan.service";

function listen(): Promise<{ server: Server; port: number }> {
    return new Promise((resolve) => {
        const server = createServer((socket) => socket.end());
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            resolve({ server, port: typeof address === "object" && address ? address.port : 0 });
        });
    });
}

describe("probePort and probePorts", () => {
    it("tells a listening port from one that refuses", async () => {
        const { server, port } = await listen();
        // A freed ephemeral port can be taken by a parallel test at once; port 1 is privileged, so none can bind it.
        const closed = 1;
        try {
            await expect(probePort("127.0.0.1", port)).resolves.toBe("open");
            await expect(probePort("127.0.0.1", closed)).resolves.toBe("closed");
            await expect(probePorts("127.0.0.1", [closed, port])).resolves.toEqual({ open: [port], silent: [] });
            await expect(probePorts("127.0.0.1", [])).resolves.toEqual({ open: [], silent: [] });
        } finally {
            server.close();
        }
    });

    it("tells a port that gives no answer at all from one that refuses", async () => {
        // 192.0.2.0/24 is reserved for documentation and never answers.
        await expect(probePort("192.0.2.1", 443, 50)).resolves.toBe("silent");
        await expect(probePorts("192.0.2.1", [443, 80], 50)).resolves.toEqual({ open: [], silent: [80, 443] });
    });
});

describe("ExposureScanService", () => {
    const now = new Date("2026-09-25T12:00:00Z");
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.exposureFindMany.mockResolvedValue([]);
        mocks.reportFindUnique.mockResolvedValue(null);
        mocks.nodeFindUnique.mockResolvedValue({ agentVersion: "0.3.0", securityAppliedRevision: "rev-1" });
        mocks.desiredStateFor.mockResolvedValue({ revision: "rev-1" });
    });

    afterEach(() => vi.restoreAllMocks());

    it("scans never-scanned, stale and requested Servers first, five per pass, skipping private addresses and Servers behind NAT", async () => {
        const node = (
            id: string,
            observedPublicIpv4: string,
            scannedAt: Date | null,
            requested: Date | null = null,
            reachability = "PUBLIC",
        ) => ({
            id,
            computeId: "compute-1",
            reachability,
            observedPublicIpv4,
            securityCheckRequestedAt: requested,
            exposureScan: scannedAt ? { scannedAt } : null,
        });
        mocks.nodeFindMany.mockResolvedValue([
            node("fresh", "45.33.1.10", hoursAgo(1)),
            node("requested", "45.33.1.11", hoursAgo(1), hoursAgo(0.5)),
            node("stale", "45.33.1.12", hoursAgo(7)),
            node("never", "45.33.1.13", null),
            node("private", "10.0.0.5", null),
            node("behind-nat", "45.33.1.17", null, null, "NAT"),
            node("stale-2", "45.33.1.14", hoursAgo(8)),
            node("stale-3", "45.33.1.15", hoursAgo(9)),
            node("stale-4", "45.33.1.16", hoursAgo(10)),
        ]);
        const scanned: string[] = [];
        const scanServer = vi.spyOn(exposureScanService, "scanServer").mockImplementation(async (target) => {
            scanned.push(target.id);
        });

        await exposureScanService.scanDue(now);

        expect(mocks.nodeFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { status: "ACTIVE", reachability: "PUBLIC", observedPublicIpv4: { not: null } },
            }),
        );
        expect(scanned).toEqual(["never", "stale-4", "stale-3", "stale-2", "stale"]);
        expect(scanServer).toHaveBeenCalledWith({ id: "never", computeId: "compute-1", address: "45.33.1.13" });
        expect(SCAN_INTERVAL_MS).toBe(6 * 3_600_000);
    });

    it("scans common ports, App public ports and the Server's own public listeners, and stores the result", async () => {
        const { server, port } = await listen();
        const report = cleanSecurityReport();
        report.listening.push(
            { protocol: "tcp", address: "0.0.0.0", port, processes: ["node"], scope: "public" },
            { protocol: "tcp", address: "127.0.0.1", port: 6444, processes: ["containerd"], scope: "local" },
        );
        mocks.reportFindUnique.mockResolvedValue({ facts: securityReportAsJson(report) });
        mocks.exposureFindMany.mockResolvedValue([{ publicPort: 30432 }, { publicPort: 70000 }]);
        mocks.intendedTcpPorts.mockResolvedValueOnce([[port, port]]);
        try {
            await exposureScanService.scanServer({ id: "node-1", computeId: "compute-1", address: "127.0.0.1" });
        } finally {
            server.close();
        }

        expect(mocks.exposureFindMany).toHaveBeenCalledWith({
            where: { computeId: "compute-1", protocol: "TCP" },
            select: { publicPort: true },
        });
        const { create, update, where } = mocks.scanUpsert.mock.calls[0][0];
        expect(where).toEqual({ nodeId: "node-1" });
        expect(create).toEqual({ nodeId: "node-1", ...update });
        expect(update.openTcpPorts).toContain(port);
        expect(update.intendedOpenTcpPorts).toEqual([port]);
        expect(mocks.intendedTcpPorts).toHaveBeenCalledWith("node-1", "compute-1");
        expect(update).toMatchObject({ address: "127.0.0.1" });
        expect(update.scannedPorts).toBe(new Set([...COMMON_TCP_PORTS, 80, 443, 30432, port]).size);
    });

    it("finds nothing open on an address it cannot reach, ignoring an unreadable report", async () => {
        mocks.reportFindUnique.mockResolvedValue({ facts: { not: "a report" } });
        await exposureScanService.scanServer({ id: "node-1", computeId: "compute-1", address: "invalid.invalid" });

        expect(mocks.scanUpsert.mock.calls[0][0].update).toMatchObject({
            openTcpPorts: [],
            scannedPorts: new Set([...COMMON_TCP_PORTS, 80, 443]).size,
        });
    }, 30_000);

    it("keeps no scan while the Server's firewall has a change to apply, such as a public database closing", async () => {
        const { server, port } = await listen();
        const target = { id: "node-1", computeId: "compute-1", address: "127.0.0.1" };
        mocks.exposureFindMany.mockResolvedValue([{ publicPort: port }]);
        try {
            mocks.desiredStateFor.mockResolvedValueOnce({ revision: "rev-2" });
            await exposureScanService.scanServer(target);
            expect(mocks.intendedTcpPorts).not.toHaveBeenCalled();

            mocks.desiredStateFor
                .mockResolvedValueOnce({ revision: "rev-1" })
                .mockResolvedValueOnce({ revision: "rev-2" });
            await exposureScanService.scanServer(target);
            expect(mocks.scanUpsert).not.toHaveBeenCalled();

            await exposureScanService.scanServer(target);
            expect(mocks.scanUpsert.mock.calls[0][0].update.openTcpPorts).toContain(port);

            mocks.nodeFindUnique.mockResolvedValue({ agentVersion: "0.2.0", securityAppliedRevision: null });
            await exposureScanService.scanServer(target);
            expect(mocks.scanUpsert).toHaveBeenCalledTimes(2);
        } finally {
            server.close();
        }
    });
});
