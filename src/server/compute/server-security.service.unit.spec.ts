import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";
import { serverSecurityReportZodModel } from "@/shared/model/server-security-report.model";

const mocks = vi.hoisted(() => ({
    authorize: vi.fn(),
    reportFindUnique: vi.fn(),
    reportUpsert: vi.fn(),
    nodeFindUnique: vi.fn(),
    nodeFindMany: vi.fn(),
    nodeUpdateMany: vi.fn(),
    exposureFindMany: vi.fn(),
    databaseFindMany: vi.fn(),
    signalNodeWork: vi.fn(),
    policyFindMany: vi.fn(),
    ruleFindMany: vi.fn(),
    computeFindMany: vi.fn(),
    trafficBlockingFindMany: vi.fn(),
    recordSignIns: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            serverSecurityReport: { findUnique: mocks.reportFindUnique, upsert: mocks.reportUpsert },
            computeNode: {
                findUnique: mocks.nodeFindUnique,
                findMany: mocks.nodeFindMany,
                updateMany: mocks.nodeUpdateMany,
            },
            appPublicPort: { findMany: mocks.exposureFindMany },
            app: { findMany: mocks.databaseFindMany },
            computeSecurityPolicy: { findMany: mocks.policyFindMany },
            computeFirewallRule: { findMany: mocks.ruleFindMany },
            compute: { findMany: mocks.computeFindMany },
            computeTrafficBlocking: { findMany: mocks.trafficBlockingFindMany },
            failedKernel: { findMany: async () => [] },
            computeFailedKernel: { findMany: async () => [] },
        },
    },
}));
vi.mock("./security-policy.service", () => ({
    openAt: (now: Date) => ({ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }),
}));
vi.mock("./server-access.service", () => ({
    default: { recordSignIns: mocks.recordSignIns },
}));
vi.mock("./node-work-signal.utils", () => ({ signalNodeWork: mocks.signalNodeWork }));

import serverSecurityService from "./server-security.service";

const now = new Date("2026-09-25T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

const reported = (facts = cleanSecurityReport(now), at = now) => ({
    facts,
    collectedAt: at,
    receivedAt: at,
    securityUpdatesSince: null,
});

function row(overrides: Record<string, unknown> = {}) {
    return {
        id: "node-1",
        name: "test-bed-1",
        reachability: "PUBLIC",
        observedPublicIpv4: "203.0.113.10",
        computeId: "compute-1",
        agentVersion: "0.3.0",
        securityCheckRequestedAt: null,
        securityAppliedAt: null,
        securityFailedAt: null,
        securityApplyError: null,
        sshPasswordKept: false,
        securityReport: reported(),
        compute: { securityPolicy: null },
        exposureScan: { openTcpPorts: [80, 443], scannedAt: now },
        ...overrides,
    };
}

async function ingestReport(credential: string, body: unknown) {
    const node = await mocks.authorize(credential);
    if (!node) return false;
    await serverSecurityService.storeReport(node, serverSecurityReportZodModel.parse(body));
    return true;
}

describe("ServerSecurityService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers({ now, toFake: ["Date"] });
        mocks.authorize.mockResolvedValue({ id: "node-1" });
        mocks.exposureFindMany.mockResolvedValue([]);
        mocks.databaseFindMany.mockResolvedValue([]);
        mocks.policyFindMany.mockResolvedValue([]);
        mocks.ruleFindMany.mockResolvedValue([]);
        mocks.computeFindMany.mockResolvedValue([{ id: "compute-1", generation: 1 }]);
        mocks.trafficBlockingFindMany.mockResolvedValue([]);
    });

    afterEach(() => vi.useRealTimers());

    describe("ingestReport", () => {
        it("refuses an unknown credential without reading the body", async () => {
            mocks.authorize.mockResolvedValue(undefined);
            await expect(ingestReport("bad", { not: "a report" })).resolves.toBe(false);
            expect(mocks.reportUpsert).not.toHaveBeenCalled();
        });

        it("rejects a report of another schema", async () => {
            await expect(ingestReport("good", { ...cleanSecurityReport(), schemaVersion: 2 })).rejects.toThrow();
            expect(mocks.reportUpsert).not.toHaveBeenCalled();
        });

        it("stores the facts and starts timing security updates when they first appear", async () => {
            mocks.reportFindUnique.mockResolvedValue({ securityUpdatesSince: null });
            const report = cleanSecurityReport(minutesAgo(1));
            report.updates.securityCount = 2;

            await expect(ingestReport("good", securityReportAsJson(report))).resolves.toBe(true);

            const values = {
                facts: report,
                collectedAt: minutesAgo(1),
                receivedAt: now,
                securityUpdatesSince: now,
            };
            expect(mocks.reportUpsert).toHaveBeenCalledWith({
                where: { nodeId: "node-1" },
                create: { nodeId: "node-1", ...values },
                update: values,
            });
        });

        it("keeps the first sighting while updates wait, and clears it once they are installed", async () => {
            const since = minutesAgo(600);
            mocks.reportFindUnique.mockResolvedValue({ securityUpdatesSince: since });
            const pending = cleanSecurityReport(now);
            pending.updates.securityCount = 1;
            await ingestReport("good", pending);
            expect(mocks.reportUpsert.mock.calls[0][0].update.securityUpdatesSince).toEqual(since);

            await ingestReport("good", cleanSecurityReport(now));
            expect(mocks.reportUpsert.mock.calls[1][0].update.securityUpdatesSince).toBeNull();
        });
    });

    it("hands each report's sign-ins on with the previous report, or none when it cannot be read", async () => {
        const previous = cleanSecurityReport(minutesAgo(360));
        mocks.reportFindUnique.mockResolvedValue({ securityUpdatesSince: null, facts: securityReportAsJson(previous) });
        const report = cleanSecurityReport(now);
        await ingestReport("good", securityReportAsJson(report));
        expect(mocks.recordSignIns).toHaveBeenLastCalledWith({ id: "node-1" }, previous, report);

        mocks.reportFindUnique.mockResolvedValue({ securityUpdatesSince: null, facts: { schemaVersion: 0 } });
        await ingestReport("good", securityReportAsJson(report));
        expect(mocks.recordSignIns).toHaveBeenLastCalledWith({ id: "node-1" }, null, report);
    });

    it("asks every active Server of the Compute for a check and wakes its Agent", async () => {
        mocks.nodeFindMany.mockResolvedValue([{ id: "node-1" }, { id: "node-2" }]);

        await serverSecurityService.requestCheck("compute-1");

        expect(mocks.nodeFindMany).toHaveBeenCalledWith({
            where: { computeId: "compute-1", status: "ACTIVE" },
            select: { id: true },
        });
        expect(mocks.nodeUpdateMany).toHaveBeenCalledWith({
            where: { id: { in: ["node-1", "node-2"] } },
            data: { securityCheckRequestedAt: now },
        });
        expect(mocks.signalNodeWork.mock.calls).toEqual([["node-1"], ["node-2"]]);
    });

    describe("getComputeSecurity", () => {
        it("shows each Server's state, and the Compute's weakest score and total findings", async () => {
            const exposed = cleanSecurityReport(now);
            exposed.listening.push(
                { protocol: "tcp", address: "0.0.0.0", port: 111, processes: ["rpcbind"], scope: "public" },
                { protocol: "tcp", address: "::", port: 111, processes: ["systemd"], scope: "public" },
            );
            mocks.nodeFindMany.mockResolvedValue([
                row({
                    id: "node-1",
                    securityReport: reported(exposed),
                    exposureScan: { openTcpPorts: [443, 111, 80, 30432], scannedAt: now },
                }),
                row({ id: "node-2", name: "test-bed-2" }),
                row({ id: "node-3", name: "new", securityReport: null, exposureScan: null }),
                row({ id: "node-4", name: "old", agentVersion: "0.2.0", securityReport: null, exposureScan: null }),
                row({ id: "node-5", name: "unknown", agentVersion: null, securityReport: null, exposureScan: null }),
            ]);
            mocks.exposureFindMany.mockResolvedValue([
                { computeId: "compute-1", publicPort: 30432, app: { name: "game", allowedAddresses: [] } },
                { computeId: "compute-2", publicPort: 111, app: { name: "other", allowedAddresses: [] } },
            ]);

            const view = await serverSecurityService.getComputeSecurity("compute-1", now);

            expect(mocks.exposureFindMany).toHaveBeenCalledWith(
                expect.objectContaining({ where: { computeId: { in: ["compute-1"] }, protocol: "TCP" } }),
            );
            expect(view.servers.map(({ nodeId, status, score, state }) => ({ nodeId, status, score, state }))).toEqual([
                { nodeId: "node-1", status: "REPORTED", score: 88, state: "NEEDS_ATTENTION" },
                { nodeId: "node-2", status: "REPORTED", score: 100, state: "PROTECTED" },
                { nodeId: "node-3", status: "WAITING", score: 100, state: "PROTECTED" },
                { nodeId: "node-4", status: "UPDATE_AGENT", score: 100, state: "PROTECTED" },
                { nodeId: "node-5", status: "UPDATE_AGENT", score: 100, state: "PROTECTED" },
            ]);
            expect(view.servers[0].findings.map(({ id }) => id)).toEqual(["exposed-port:tcp:111"]);
            expect(view.servers[0].summary).toMatchObject({
                os: "Ubuntu 26.04.1 LTS",
                firewall: true,
                openTcpPorts: [
                    { port: 80, purpose: "Web traffic" },
                    { port: 111, purpose: null },
                    { port: 443, purpose: "Web traffic" },
                    { port: 30432, purpose: "game · App public port" },
                ],
                publicListeners: [
                    { protocol: "tcp", port: 80, processes: ["fastploy-proxy"] },
                    { protocol: "tcp", port: 111, processes: ["rpcbind", "systemd"] },
                    { protocol: "tcp", port: 443, processes: ["fastploy-proxy"] },
                    { protocol: "udp", port: 51820, processes: [] },
                ],
            });
            expect(view.servers[2].summary).toBeNull();
            expect(view).toMatchObject({
                score: 88,
                state: "NEEDS_ATTENTION",
                counts: { critical: 0, high: 1, medium: 0, low: 0 },
            });
        });

        it("asks for no restart toward a kernel that did not boot on the Server", async () => {
            const report = cleanSecurityReport(now);
            report.kernel.newestInstalled = "7.0.0-35-generic";
            const facts = reported(report);
            mocks.nodeFindMany.mockResolvedValue([
                row({ id: "node-1", securityReport: facts, unbootableKernel: "7.0.0-35-generic" }),
                row({ id: "node-2", name: "test-bed-2", securityReport: facts, unbootableKernel: null }),
            ]);

            const view = await serverSecurityService.getComputeSecurity("compute-1", now);

            expect(view.servers.map(({ findings }) => findings.map(({ id }) => id))).toEqual([
                [],
                ["restart-required"],
            ]);
        });

        it("counts a check as running until both answers arrive, for three minutes at most", async () => {
            mocks.nodeFindMany.mockResolvedValue([
                row({ id: "reported-and-scanned", securityCheckRequestedAt: minutesAgo(1) }),
                row({
                    id: "scan-missing",
                    securityCheckRequestedAt: minutesAgo(1),
                    exposureScan: { openTcpPorts: [], scannedAt: minutesAgo(2) },
                }),
                row({
                    id: "report-missing",
                    securityCheckRequestedAt: minutesAgo(1),
                    // Collected before the request, it arrived after it.
                    securityReport: { ...reported(), collectedAt: minutesAgo(2) },
                }),
                row({ id: "never-reported", securityCheckRequestedAt: minutesAgo(1), securityReport: null }),
                row({ id: "never-scanned", securityCheckRequestedAt: minutesAgo(1), exposureScan: null }),
                row({ id: "gave-up", securityCheckRequestedAt: minutesAgo(4), exposureScan: null }),
            ]);

            const view = await serverSecurityService.getComputeSecurity("compute-1", minutesAgo(-0.5));

            expect(view.servers.map(({ nodeId, checking }) => [nodeId, checking])).toEqual([
                ["reported-and-scanned", false],
                ["scan-missing", true],
                ["report-missing", true],
                ["never-reported", true],
                ["never-scanned", true],
                ["gave-up", false],
            ]);
        });

        it("treats ports opened to anyone by a firewall rule as intended only while the lockdown is on", async () => {
            const scanned = row({ exposureScan: { openTcpPorts: [80, 5432, 9000], scannedAt: now } });
            mocks.nodeFindMany.mockResolvedValue([scanned]);
            mocks.ruleFindMany.mockResolvedValue([
                { computeId: "compute-1", nodeId: null, portStart: 5432, portEnd: 5432, description: "" },
                { computeId: "compute-1", nodeId: "node-2", portStart: 9000, portEnd: 9000, description: "Admin" },
            ]);
            const exposedIds = async () =>
                (await serverSecurityService.getComputeSecurity("compute-1", now)).servers[0].findings
                    .map(({ id }) => id)
                    .filter((id) => id.startsWith("exposed-port"));

            expect(await exposedIds()).toEqual(["exposed-port:tcp:9000"]);
            mocks.policyFindMany.mockResolvedValue([{ computeId: "compute-1", lockdown: "OFF" }]);
            expect(await exposedIds()).toEqual(["exposed-port:tcp:5432", "exposed-port:tcp:9000"]);
        });

        it("counts the ports public databases open as intended and says which databases they serve", async () => {
            mocks.nodeFindMany.mockResolvedValue([
                row({ exposureScan: { openTcpPorts: [80, 5432, 6379, 6543, 30306, 27017], scannedAt: now } }),
            ]);
            const database = (name: string, appType: string, environment: string, publicPort?: number) => ({
                name,
                appType,
                connectionPooling: appType === "POSTGRES",
                environment: { name: environment, computeId: "compute-1" },
                publicPorts: publicPort ? [{ publicPort }] : [],
            });
            mocks.databaseFindMany.mockResolvedValue([
                database("db", "POSTGRES", "Production"),
                database("db", "POSTGRES", "Staging"),
                database("cache", "REDIS", "Production"),
                database("shop", "MYSQL", "Production", 30306),
            ]);
            mocks.exposureFindMany.mockResolvedValue([
                { computeId: "compute-1", publicPort: 30306, app: { name: "shop", allowedAddresses: [] } },
            ]);

            const [server] = (await serverSecurityService.getComputeSecurity("compute-1", now)).servers;

            expect(mocks.databaseFindMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { environment: { computeId: { in: ["compute-1"] } }, publicDomain: { not: null } },
                }),
            );
            expect(server.findings.map(({ id }) => id)).toEqual(["exposed-port:tcp:27017"]);
            expect(server.summary?.openTcpPorts).toEqual([
                { port: 80, purpose: "Web traffic" },
                { port: 5432, purpose: "Public PostgreSQL: db (Production), db (Staging)" },
                { port: 6379, purpose: "Public Redis: cache (Production)" },
                { port: 6543, purpose: "Public PostgreSQL pooler: db (Production), db (Staging)" },
                { port: 27017, purpose: null },
                { port: 30306, purpose: "Public MySQL: shop (Production)" },
            ]);
        });

        it("says what SSH does from a current report only, and which ports the last scan reached", async () => {
            const ssh = (change: Partial<ReturnType<typeof cleanSecurityReport>["ssh"]>) => {
                const report = cleanSecurityReport(now);
                Object.assign(report.ssh, change);
                return reported(report);
            };
            mocks.nodeFindMany.mockResolvedValue([
                row({ id: "off", securityReport: ssh({ active: false }) }),
                row({ id: "not-installed", securityReport: ssh({ installed: false }) }),
                row({ id: "keys", exposureScan: { openTcpPorts: [443, 22, 80], scannedAt: now } }),
                row({ id: "passwords", securityReport: ssh({ passwordAuthentication: "yes" }) }),
                row({ id: "kept", sshPasswordKept: true, securityReport: ssh({ passwordAuthentication: "yes" }) }),
                row({
                    id: "outdated",
                    securityReport: reported(undefined, minutesAgo(25 * 60)),
                }),
                row({ id: "waiting", securityReport: null, exposureScan: null }),
            ]);

            const view = await serverSecurityService.getComputeSecurity("compute-1", now);

            expect(view.servers.map(({ nodeId, ssh, openTcpPorts }) => [nodeId, ssh, openTcpPorts])).toEqual([
                ["off", "OFF", [80, 443]],
                ["not-installed", "OFF", [80, 443]],
                ["keys", "KEYS_ONLY", [22, 80, 443]],
                ["passwords", "PASSWORDS", [80, 443]],
                ["kept", "PASSWORDS_KEPT", [80, 443]],
                ["outdated", null, [80, 443]],
                ["waiting", null, null],
            ]);
        });

        it("reads only open rules, and counts no TCP port as the private network's", async () => {
            mocks.nodeFindMany.mockResolvedValue([
                row({
                    exposureScan: { openTcpPorts: [80, 51820], blockedTcpPorts: [443, 5432], scannedAt: now },
                }),
            ]);
            mocks.ruleFindMany.mockResolvedValue([
                { computeId: "compute-1", nodeId: null, portStart: 5432, portEnd: 5432, description: "" },
            ]);

            const [existing] = (await serverSecurityService.getComputeSecurity("compute-1", now)).servers;

            expect(mocks.ruleFindMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: {
                        computeId: { in: ["compute-1"] },
                        protocol: "TCP",
                        source: null,
                        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
                    },
                }),
            );
            expect(existing.findings.map(({ id }) => id)).toEqual([
                "exposed-port:tcp:51820",
                "blocked-port:tcp:443",
                "blocked-port:tcp:5432",
            ]);
            expect(existing.summary?.openTcpPorts).toContainEqual({ port: 51820, purpose: null });

            mocks.computeFindMany.mockResolvedValue([{ id: "compute-1", generation: 2 }]);
            const [generationTwo] = (await serverSecurityService.getComputeSecurity("compute-1", now)).servers;
            expect(generationTwo.summary?.openTcpPorts).toContainEqual({ port: 51820, purpose: null });
            await expect(serverSecurityService.intendedTcpPorts("node-1", "compute-1")).resolves.toEqual([
                [80, 80],
                [443, 443],
                [5432, 5432],
            ]);
            await expect(serverSecurityService.servedTcpPorts("node-1", "compute-1")).resolves.toEqual([
                [80, 80],
                [443, 443],
            ]);
        });

        it("expects a port that keeps the client's address only on the Servers running its App", async () => {
            mocks.ruleFindMany.mockResolvedValue([]);
            mocks.exposureFindMany.mockResolvedValue([
                {
                    computeId: "compute-1",
                    publicPort: 30881,
                    keepClientAddress: true,
                    app: { name: "livekit", allowedAddresses: [], replicaRows: [{ serverId: "node-2" }] },
                },
            ]);
            // Elsewhere it stays silent, which is not a provider firewall dropping it.
            await expect(serverSecurityService.intendedTcpPorts("node-1", "compute-1")).resolves.toEqual([
                [80, 80],
                [443, 443],
            ]);
            await expect(serverSecurityService.intendedTcpPorts("node-2", "compute-1")).resolves.toEqual([
                [80, 80],
                [443, 443],
                [30881, 30881],
            ]);
        });

        it("leaves ports open only to an App's allowed addresses out of those open to anyone, while the firewall is on", async () => {
            mocks.computeFindMany.mockResolvedValue([{ id: "compute-1", generation: 1 }]);
            mocks.ruleFindMany.mockResolvedValue([]);
            mocks.databaseFindMany.mockResolvedValue([
                {
                    name: "shop",
                    appType: "MYSQL",
                    connectionPooling: false,
                    environment: { name: "Production", computeId: "compute-1" },
                    publicPorts: [{ publicPort: 30306 }],
                },
            ]);
            mocks.exposureFindMany.mockResolvedValue([
                {
                    computeId: "compute-1",
                    publicPort: 30306,
                    app: { name: "shop", allowedAddresses: ["203.0.113.7"] },
                },
                {
                    computeId: "compute-1",
                    publicPort: 30432,
                    app: { name: "game", allowedAddresses: ["10.0.0.0/8"] },
                },
                { computeId: "compute-1", publicPort: 30500, app: { name: "open", allowedAddresses: [] } },
            ]);
            // A scan from outside that gets no answer there is the allow list working, not a provider firewall.
            await expect(serverSecurityService.intendedTcpPorts("node-1", "compute-1")).resolves.toEqual([
                [80, 80],
                [443, 443],
                [30500, 30500],
            ]);
            mocks.policyFindMany.mockResolvedValue([{ computeId: "compute-1", lockdown: "OFF" }]);
            await expect(serverSecurityService.intendedTcpPorts("node-1", "compute-1")).resolves.toEqual([
                [80, 80],
                [443, 443],
                [30306, 30306],
                [30306, 30306],
                [30432, 30432],
                [30500, 30500],
            ]);
        });

        it("reports what failed when the Server applied the lockdown", async () => {
            mocks.nodeFindMany.mockResolvedValue([row({ securityApplyError: "firewall: refused" })]);
            const view = await serverSecurityService.getComputeSecurity("compute-1", now);
            expect(view.servers[0].findings.map(({ id }) => id)).toEqual(["lockdown-failed"]);
        });

        it("counts a Server whose firewall failed before its first report", async () => {
            const failed = { securityFailedAt: now, securityApplyError: "firewall: refused" };
            mocks.nodeFindMany.mockResolvedValue([row({ ...failed, securityReport: null, exposureScan: null })]);
            const view = await serverSecurityService.getComputeSecurity("compute-1", now);
            expect(view).toMatchObject({ score: 70, state: "AT_RISK", counts: { critical: 1 } });
            expect(view.servers[0].findings.map(({ id }) => id)).toEqual(["firewall-not-loaded"]);
        });

        it("has no score or state before any Server reports", async () => {
            mocks.nodeFindMany.mockResolvedValue([row({ securityReport: null, exposureScan: null })]);
            const view = await serverSecurityService.getComputeSecurity("compute-1");
            expect(view).toMatchObject({ score: null, state: null });
            expect(view.servers[0]).toMatchObject({ receivedAt: null, scannedAt: null, checking: false });
        });
    });

    it("says nothing of a Server whose stored report can't be read, and lists the others' findings", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const of = (id: string, facts: object) => ({
            ...row({ exposureScan: null }),
            id,
            securityReport: { ...reported(cleanSecurityReport(now)), facts },
            computeId: "compute-1",
            compute: { name: "Production", organizationId: "org-1", securityPolicy: null },
        });
        const guest = cleanSecurityReport(now);
        guest.accounts.emptyPasswordAccounts = ["guest"];
        mocks.nodeFindMany.mockResolvedValue([of("node-1", { schemaVersion: 0 }), of("node-2", guest)]);

        const servers = await serverSecurityService.findingsForActiveServers(now);

        expect(servers).toMatchObject([
            { id: "node-1", findings: null },
            { id: "node-2", findings: [{ id: "empty-passwords" }] },
        ]);
        expect(logged).toHaveBeenCalledOnce();
        logged.mockRestore();
    });

    it("lists findings of every active Server that reported, with its Compute's App public ports", async () => {
        const report = cleanSecurityReport(now);
        report.accounts.emptyPasswordAccounts = ["guest"];
        mocks.nodeFindMany.mockResolvedValue([
            {
                ...row({ exposureScan: { openTcpPorts: [80, 30432], scannedAt: now } }),
                securityReport: reported(report),
                computeId: "compute-1",
                compute: { name: "Production", organizationId: "org-1", securityPolicy: null },
            },
        ]);
        mocks.exposureFindMany.mockResolvedValue([
            { computeId: "compute-1", publicPort: 30432, app: { name: "game", allowedAddresses: [] } },
            { computeId: "compute-2", publicPort: 80, app: { name: "other", allowedAddresses: [] } },
        ]);

        const servers = await serverSecurityService.findingsForActiveServers(now);

        expect(mocks.nodeFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    status: "ACTIVE",
                    OR: [{ securityReport: { isNot: null } }, { securityApplyError: { not: null } }],
                    compute: { status: { not: "DECOMMISSIONING" } },
                },
            }),
        );
        expect(servers).toEqual([
            {
                id: "node-1",
                name: "test-bed-1",
                computeId: "compute-1",
                computeName: "Production",
                organizationId: "org-1",
                findings: [expect.objectContaining({ id: "empty-passwords" })],
            },
        ]);
    });
});
