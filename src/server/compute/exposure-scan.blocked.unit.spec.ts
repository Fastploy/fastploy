const mocks = vi.hoisted(() => ({
    /** The last answer repeats. Ports not listed refuse. */
    answers: new Map<number, ("open" | "closed" | "silent")[]>(),
    tries: [] as { port: number; timeoutMs: number }[],
    scanUpsert: vi.fn(),
    nodeFindUnique: vi.fn(),
    intendedTcpPorts: vi.fn(),
    servedTcpPorts: vi.fn(),
    report: null as unknown,
}));

vi.mock("node:net", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:net")>()),
    Socket: class {
        private handlers = new Map<string, () => void>();
        private onTimeout = () => {};
        private timeoutMs = 0;
        setTimeout(timeoutMs: number, callback: () => void) {
            this.timeoutMs = timeoutMs;
            this.onTimeout = callback;
        }
        once(event: string, callback: () => void) {
            this.handlers.set(event, callback);
        }
        destroy() {}
        connect(port: number) {
            const answers = mocks.answers.get(port) ?? ["closed"];
            const tries = mocks.tries.filter((attempt) => attempt.port === port).length;
            mocks.tries.push({ port, timeoutMs: this.timeoutMs });
            const answer = answers[Math.min(tries, answers.length - 1)];
            queueMicrotask(() => {
                if (answer === "silent") this.onTimeout();
                else this.handlers.get(answer === "open" ? "connect" : "error")?.();
            });
        }
    },
}));
vi.mock("./server-security.service", () => ({
    default: { intendedTcpPorts: mocks.intendedTcpPorts, servedTcpPorts: mocks.servedTcpPorts },
}));
vi.mock("./security-policy.service", () => ({ default: { desiredStateFor: async () => ({ revision: "rev-1" }) } }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            computeNode: { findUnique: mocks.nodeFindUnique },
            appPublicPort: { findMany: async () => [] },
            serverSecurityReport: { findUnique: async () => mocks.report },
            serverExposureScan: { upsert: mocks.scanUpsert },
        },
    },
}));

import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";
import exposureScanService from "./exposure-scan.service";

const target = { id: "node-1", computeId: "compute-1", publicIpv4: "45.33.1.10" };
const scanned = () => mocks.scanUpsert.mock.lastCall?.[0].update;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.answers.clear();
    mocks.tries = [];
    mocks.report = null;
    mocks.nodeFindUnique.mockResolvedValue({
        agentVersion: "0.3.0",
        securityAppliedRevision: "rev-1",
        lastSeenAt: new Date(),
    });
    mocks.intendedTcpPorts.mockResolvedValue([
        [80, 80],
        [443, 443],
        [3306, 3306],
        [5432, 5432],
        [30000, 30100],
    ]);
    mocks.servedTcpPorts.mockResolvedValue([
        [80, 80],
        [443, 443],
        [3306, 3306],
        [5432, 5432],
    ]);
});

it("finds ports Fastploy opens that get no answer twice, and leaves silent ports it does not open alone", async () => {
    mocks.answers.set(80, ["silent"]);
    mocks.answers.set(443, ["open"]);
    mocks.answers.set(5432, ["silent", "open"]);
    mocks.answers.set(3306, ["closed"]);
    mocks.answers.set(22, ["silent"]);

    await exposureScanService.scanServer(target);

    expect(scanned()).toMatchObject({ openTcpPorts: [443], intendedOpenTcpPorts: [443], blockedTcpPorts: [80] });
    expect(mocks.tries.some(({ port }) => port === 5432)).toBe(true);
    expect(mocks.tries.some(({ port }) => port === 30000)).toBe(false);
    expect(mocks.tries.filter(({ port }) => port === 80).map(({ timeoutMs }) => timeoutMs)).toEqual([1_500, 5_000]);
    expect(mocks.tries.filter(({ port }) => port === 22)).toHaveLength(1);
});

it("blames nothing while the Server is down, since then every port is silent", async () => {
    mocks.nodeFindUnique.mockResolvedValue({
        agentVersion: "0.3.0",
        securityAppliedRevision: "rev-1",
        lastSeenAt: new Date(Date.now() - 10 * 60_000),
    });
    mocks.answers.set(80, ["silent"]);
    mocks.answers.set(443, ["silent"]);

    await exposureScanService.scanServer(target);

    expect(scanned()).toMatchObject({ openTcpPorts: [], blockedTcpPorts: [] });
    expect(mocks.tries.filter(({ port }) => port === 80)).toHaveLength(1);
});

it("checks a Server whose Agent runs no firewall of Fastploy's too, while it is up", async () => {
    mocks.nodeFindUnique.mockResolvedValue({
        agentVersion: "0.2.0",
        securityAppliedRevision: null,
        lastSeenAt: new Date(),
    });
    mocks.answers.set(443, ["silent"]);

    await exposureScanService.scanServer(target);

    expect(scanned()).toMatchObject({ blockedTcpPorts: [443] });
});

it("blames nothing for a rule's silent port unless a program listens on it, since a refusal can be dropped too", async () => {
    // The Server refuses, and the provider drops the refusal.
    mocks.intendedTcpPorts.mockResolvedValue([
        [443, 443],
        [22, 22],
        [8443, 8443],
    ]);
    mocks.servedTcpPorts.mockResolvedValue([[443, 443]]);
    const report = cleanSecurityReport();
    report.listening.push({ protocol: "tcp", address: "0.0.0.0", port: 8443, scope: "public", processes: ["app"] });
    mocks.report = { facts: securityReportAsJson(report) };
    mocks.answers.set(22, ["silent"]);
    mocks.answers.set(8443, ["silent"]);

    await exposureScanService.scanServer(target);

    expect(scanned()).toMatchObject({ blockedTcpPorts: [8443] });
    expect(mocks.tries.filter(({ port }) => port === 22)).toHaveLength(1);
});
