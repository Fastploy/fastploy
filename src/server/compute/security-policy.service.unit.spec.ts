const mocks = vi.hoisted(() => ({
    policyFindUnique: vi.fn(),
    policyCreateMany: vi.fn(),
    policyUpdate: vi.fn(),
    ruleCreate: vi.fn(),
    ruleFindMany: vi.fn(),
    ruleDeleteMany: vi.fn(),
    ruleDelete: vi.fn(),
    nodeFindUnique: vi.fn(),
    nodeFindFirst: vi.fn(),
    nodeFindMany: vi.fn(),
    nodeUpdate: vi.fn(),
    exposureFindMany: vi.fn(),
    appFindMany: vi.fn(),
    computeFindUniqueOrThrow: vi.fn(),
    authorize: vi.fn(),
    signalNodeWork: vi.fn(),
    record: vi.fn(),
    desiredBlocking: vi.fn(),
}));

vi.mock("../adapters/db.client", () => {
    const client = {
        computeSecurityPolicy: {
            findUnique: mocks.policyFindUnique,
            createMany: mocks.policyCreateMany,
            update: mocks.policyUpdate,
        },
        computeFirewallRule: {
            create: mocks.ruleCreate,
            findMany: mocks.ruleFindMany,
            deleteMany: mocks.ruleDeleteMany,
            delete: mocks.ruleDelete,
        },
        computeNode: {
            findUnique: mocks.nodeFindUnique,
            findFirst: mocks.nodeFindFirst,
            findMany: mocks.nodeFindMany,
            update: mocks.nodeUpdate,
        },
        appPublicPort: { findMany: mocks.exposureFindMany },
        app: { findMany: mocks.appFindMany },
        compute: { findUniqueOrThrow: mocks.computeFindUniqueOrThrow },
        $transaction: (work: (tx: unknown) => Promise<unknown>) => work(client),
    };
    return { default: { client } };
});
vi.mock("./node-work-signal.utils", () => ({ signalNodeWork: mocks.signalNodeWork }));
vi.mock("./security-activity.service", () => ({ default: { record: mocks.record } }));
vi.mock("./traffic-blocking.service", () => ({ default: { desiredFor: mocks.desiredBlocking } }));

import { firewallRuleFormZodModel } from "@/shared/model/compute-lockdown.model";
import securityPolicyService from "./security-policy.service";

const reappliedAt = new Date("2026-09-25T10:00:00Z");
const policy = (lockdown = "STANDARD") => ({ lockdown, reappliedAt, automaticSecurityUpdates: true });

function node(overrides: Record<string, unknown> = {}) {
    return {
        id: "node-1",
        name: "test-bed-1",
        computeId: "compute-1",
        networkInterface: "eth1",
        agentVersion: "0.3.0",
        securityAppliedRevision: null,
        securityAppliedAt: null,
        securityApplyError: null,
        sshPasswordKept: false,
        compute: { generation: 1 },
        ...overrides,
    };
}

const rule = (overrides: Record<string, unknown> = {}) => ({
    id: "rule-1",
    nodeId: null,
    protocol: "TCP",
    portStart: 22,
    portEnd: 22,
    source: null,
    description: "SSH",
    expiresAt: null,
    node: null,
    ...overrides,
});

const noBlocking = { addresses: [], countries: [], countryRangesHash: "", exempt: [] };

beforeEach(() => {
    vi.clearAllMocks();
    mocks.policyFindUnique.mockResolvedValue(policy());
    mocks.ruleFindMany.mockResolvedValue([]);
    mocks.exposureFindMany.mockResolvedValue([]);
    mocks.appFindMany.mockResolvedValue([]);
    mocks.nodeFindMany.mockResolvedValue([{ id: "node-1" }, { id: "node-2" }]);
    mocks.desiredBlocking.mockResolvedValue({ blocking: noBlocking, webSources: null });
});

async function recordApplied(
    credential: string,
    result: { revision: string; error?: string; sshPasswordKept: boolean },
) {
    const node = await mocks.authorize(credential);
    if (!node) return false;
    await securityPolicyService.recordResultFor(node.id, result);
    return true;
}

describe("getPolicy", () => {
    it("returns the stored lockdown", async () => {
        await expect(securityPolicyService.getPolicy("compute-1")).resolves.toEqual(policy());
        expect(mocks.policyCreateMany).not.toHaveBeenCalled();
    });

    it("creates the Standard default without any rule, even when two Servers ask at the same time", async () => {
        mocks.policyFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(policy());
        mocks.policyCreateMany.mockResolvedValueOnce({ count: 1 });
        await expect(securityPolicyService.getPolicy("compute-1")).resolves.toEqual(policy());
        expect(mocks.policyCreateMany).toHaveBeenCalledWith({
            data: [{ computeId: "compute-1" }],
            skipDuplicates: true,
        });

        mocks.policyFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(policy());
        mocks.policyCreateMany.mockResolvedValueOnce({ count: 0 });
        await expect(securityPolicyService.getPolicy("compute-1")).resolves.toEqual(policy());
        expect(mocks.ruleCreate).not.toHaveBeenCalled();
    });
});

describe("desiredStateFor", () => {
    it("has nothing for an unknown Server", async () => {
        mocks.nodeFindUnique.mockResolvedValue(null);
        await expect(securityPolicyService.desiredStateFor("missing")).resolves.toBeUndefined();
    });

    it("opens web traffic, App public ports and the rules for this Server, and trusts its private interface", async () => {
        mocks.nodeFindUnique.mockResolvedValue(node());
        mocks.ruleFindMany.mockResolvedValue([
            rule(),
            rule({
                id: "rule-2",
                nodeId: "node-1",
                protocol: "UDP",
                portStart: 9000,
                portEnd: 9010,
                source: "203.0.113.0/24",
            }),
            rule({ id: "rule-3", nodeId: "node-2", portStart: 5432, portEnd: 5432 }),
        ]);
        mocks.exposureFindMany.mockResolvedValue([
            {
                id: "exposure-1",
                protocol: "TCP",
                publicPort: 30432,
                app: { name: "db", allowedAddresses: ["203.0.113.7", "2001:db8::/32"] },
            },
            { id: "exposure-2", protocol: "UDP", publicPort: 30053, app: { name: "dns", allowedAddresses: [] } },
        ]);
        mocks.nodeFindMany.mockResolvedValue([
            { id: "node-1", observedPublicIpv4: "198.51.100.20", privateIp: "10.10.0.2" },
        ]);
        const database = (name: string, appType: string, connectionPooling = false, publicPort?: number) => ({
            name,
            appType,
            connectionPooling,
            environment: { name: "Production" },
            publicPorts: publicPort ? [{ publicPort }] : [],
        });
        mocks.appFindMany.mockResolvedValue([
            database("cache", "REDIS"),
            database("orders", "POSTGRES", true),
            database("search", "POSTGRES"),
            database("db", "MYSQL", false, 30432),
        ]);

        const desired = await securityPolicyService.desiredStateFor("node-1");
        expect(mocks.appFindMany).toHaveBeenCalledWith({
            where: { environment: { computeId: "compute-1" }, publicDomain: { not: null } },
            select: {
                name: true,
                appType: true,
                connectionPooling: true,
                environment: { select: { name: true } },
                publicPorts: { select: { publicPort: true } },
            },
        });

        expect(desired).toEqual({
            revision: expect.stringMatching(/^[0-9a-f]{64}$/),
            lockdown: "STANDARD",
            automaticUpdates: true,
            trustedInterfaces: ["eth1"],
            blocking: noBlocking,
            rules: [
                { protocol: "tcp", portStart: 80, portEnd: 80, source: "" },
                { protocol: "tcp", portStart: 443, portEnd: 443, source: "" },
                { protocol: "tcp", portStart: 30432, portEnd: 30432, source: "203.0.113.7" },
                { protocol: "tcp", portStart: 30432, portEnd: 30432, source: "2001:db8::/32" },
                { protocol: "tcp", portStart: 30432, portEnd: 30432, source: "10.42.0.0/16" },
                { protocol: "tcp", portStart: 30432, portEnd: 30432, source: "10.10.0.2" },
                { protocol: "tcp", portStart: 30432, portEnd: 30432, source: "198.51.100.20" },
                { protocol: "udp", portStart: 30053, portEnd: 30053, source: "" },
                { protocol: "tcp", portStart: 5432, portEnd: 5432, source: "" },
                { protocol: "tcp", portStart: 6379, portEnd: 6379, source: "" },
                { protocol: "tcp", portStart: 6543, portEnd: 6543, source: "" },
                { protocol: "tcp", portStart: 22, portEnd: 22, source: "" },
                { protocol: "udp", portStart: 9000, portEnd: 9010, source: "203.0.113.0/24" },
            ],
        });
    });

    it("fits the largest state Fastploy accepts, with an operation and a terminal, in one Agent work answer", async () => {
        // maxSecurityWorkBytes in agent/internal/nodeagent/security.go: the most work the Server Agent reads.
        const agentWorkLimit = 1 << 20;
        const longestSource = "ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255/128";
        expect(
            firewallRuleFormZodModel.safeParse({
                ports: "10000-65535",
                protocol: "UDP",
                source: longestSource,
                keepOpen: "ALWAYS",
            }).success,
        ).toBe(true);
        mocks.nodeFindUnique.mockResolvedValue(node({ networkInterface: "n".repeat(32) }));
        mocks.ruleFindMany.mockResolvedValue(
            Array.from({ length: 200 }, (_, index) =>
                rule({
                    id: `rule-${index}`,
                    protocol: "UDP",
                    portStart: 10000 + index,
                    portEnd: 65535,
                    source: longestSource,
                }),
            ),
        );
        mocks.exposureFindMany.mockResolvedValue(
            Array.from({ length: 2768 }, (_, index) => ({
                id: `exposure-${index}`,
                protocol: "UDP",
                publicPort: 30000 + index,
                app: { name: "app", allowedAddresses: [] },
            })),
        );
        const database = (appType: string) => ({
            name: appType.toLowerCase(),
            appType,
            connectionPooling: true,
            environment: { name: "Production" },
            publicPorts: [],
        });
        mocks.appFindMany.mockResolvedValue(["POSTGRES", "REDIS", "MONGODB"].map(database));
        const longestRange = "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ff00/120";
        mocks.desiredBlocking.mockResolvedValue({
            blocking: {
                addresses: Array.from({ length: 500 }, () => longestRange),
                countries: Array.from({ length: 260 }, () => "US"),
                countryRangesHash: "f".repeat(64),
                exempt: Array.from({ length: 300 }, () => longestRange),
            },
            webSources: null,
        });

        const desired = await securityPolicyService.desiredStateFor("node-1");
        const work = {
            reportRequested: true,
            desired,
            operation: { id: crypto.randomUUID(), action: "UPDATE_SECURITY" },
            terminal: { id: crypto.randomUUID() },
        };

        expect(desired?.rules).toHaveLength(2 + 2768 + 4 + 200);
        // maxRules in agent/internal/hostpolicy/desired.go: the most rules the Server Agent applies.
        expect(desired?.rules.length).toBeLessThanOrEqual(4096);
        expect(Buffer.byteLength(JSON.stringify(work))).toBeLessThan(agentWorkLimit / 4);
    });

    it("reads only rules still open, so a temporary rule leaves the state when it closes and the revision holds between polls", async () => {
        mocks.nodeFindUnique.mockResolvedValue(node());
        mocks.ruleFindMany.mockResolvedValue([rule({ expiresAt: new Date("2026-10-23T13:00:00Z") })]);
        const first = await securityPolicyService.desiredStateFor("node-1");
        expect(mocks.ruleFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { computeId: "compute-1", OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] },
            }),
        );
        expect(first?.rules.at(-1)).toEqual({ protocol: "tcp", portStart: 22, portEnd: 22, source: "" });

        // When it closes is not part of the state: the revision changes only when the rule goes.
        mocks.ruleFindMany.mockResolvedValue([rule({ expiresAt: new Date("2026-10-30T13:00:00Z") })]);
        expect((await securityPolicyService.desiredStateFor("node-1"))?.revision).toBe(first?.revision);
        mocks.ruleFindMany.mockResolvedValue([]);
        expect((await securityPolicyService.desiredStateFor("node-1"))?.revision).not.toBe(first?.revision);
    });

    it("opens a generation 2 Server's mesh port, UDP 51820, and trusts no interface of its own", async () => {
        const server = node({ networkInterface: null, compute: { generation: 2 } });
        mocks.nodeFindUnique.mockResolvedValue(server);
        mocks.nodeFindMany.mockResolvedValue([server]);
        const desired = await securityPolicyService.desiredStateFor("node-1");
        const network = desired?.rules.filter((rule) => rule.portStart === 51820);
        expect(network).toEqual([{ protocol: "udp", portStart: 51820, portEnd: 51820, source: "" }]);
        expect(desired?.trustedInterfaces).toEqual([]);

        mocks.computeFindUniqueOrThrow.mockResolvedValue({ generation: 2 });
        const { rules } = await securityPolicyService.getView("compute-1");
        expect(rules.find((view) => view.id === "private-network")).toMatchObject({
            locked: true,
            label: "Private network",
            protocols: "UDP",
            ports: "51820",
        });
    });

    it("opens no private network port on a generation 1 Server's own network, and changes the revision on Re-apply", async () => {
        mocks.nodeFindUnique.mockResolvedValue(node());
        const first = await securityPolicyService.desiredStateFor("node-1");
        expect(first?.rules.some((desired) => desired.protocol === "udp" && desired.portStart === 51820)).toBe(false);
        expect(first?.trustedInterfaces).toEqual(["eth1"]);
        expect((await securityPolicyService.desiredStateFor("node-1"))?.revision).toBe(first?.revision);

        mocks.policyFindUnique.mockResolvedValue({ lockdown: "STANDARD", reappliedAt: new Date() });
        expect((await securityPolicyService.desiredStateFor("node-1"))?.revision).not.toBe(first?.revision);
    });
});

describe("TCP and UDP on one public port", () => {
    const exposure = (id: string, protocol: string, name: string, allowedAddresses: string[] = []) => ({
        id,
        protocol,
        publicPort: 30882,
        app: { name, allowedAddresses },
    });

    it("opens both protocols to the App's allowed addresses, and moves the revision when one is added", async () => {
        mocks.nodeFindUnique.mockResolvedValue(node());
        mocks.exposureFindMany.mockResolvedValue([exposure("tcp", "TCP", "relay", ["203.0.113.7"])]);
        const before = await securityPolicyService.desiredStateFor("node-1");

        mocks.exposureFindMany.mockResolvedValue([
            exposure("tcp", "TCP", "relay", ["203.0.113.7"]),
            exposure("udp", "UDP", "relay", ["203.0.113.7"]),
        ]);
        const after = await securityPolicyService.desiredStateFor("node-1");

        const exposed = after?.rules.filter(({ portStart }) => portStart === 30882);
        expect(exposed).toEqual([
            { protocol: "tcp", portStart: 30882, portEnd: 30882, source: "203.0.113.7" },
            { protocol: "tcp", portStart: 30882, portEnd: 30882, source: "10.42.0.0/16" },
            { protocol: "udp", portStart: 30882, portEnd: 30882, source: "203.0.113.7" },
            { protocol: "udp", portStart: 30882, portEnd: 30882, source: "10.42.0.0/16" },
        ]);
        expect(after?.revision).not.toBe(before?.revision);
    });

    it("keeps a rule once when another opens the same protocol, port and source", async () => {
        mocks.nodeFindUnique.mockResolvedValue(node());
        mocks.exposureFindMany.mockResolvedValue([exposure("udp", "UDP", "media")]);
        mocks.ruleFindMany.mockResolvedValue([rule({ protocol: "UDP", portStart: 30882, portEnd: 30882 })]);
        const desired = await securityPolicyService.desiredStateFor("node-1");
        expect(desired?.rules.filter(({ portStart }) => portStart === 30882)).toEqual([
            { protocol: "udp", portStart: 30882, portEnd: 30882, source: "" },
        ]);
    });

    it("keeps the first of equal rules in its place", async () => {
        mocks.nodeFindUnique.mockResolvedValue(node());
        mocks.ruleFindMany.mockResolvedValue([
            rule({ id: "web", portStart: 443, portEnd: 443 }),
            rule({ id: "ssh", portStart: 22, portEnd: 22 }),
            rule({ id: "ssh-again", portStart: 22, portEnd: 22 }),
        ]);
        const desired = await securityPolicyService.desiredStateFor("node-1");
        expect(desired?.rules).toEqual([
            { protocol: "tcp", portStart: 80, portEnd: 80, source: "" },
            { protocol: "tcp", portStart: 443, portEnd: 443, source: "" },
            { protocol: "tcp", portStart: 22, portEnd: 22, source: "" },
        ]);
    });

    it("lists each protocol's exposure as its own locked rule, a public MySQL's own port only for TCP", async () => {
        mocks.computeFindUniqueOrThrow.mockResolvedValue({ generation: 1 });
        mocks.nodeFindMany.mockResolvedValue([]);
        mocks.exposureFindMany.mockResolvedValue([
            { ...exposure("tcp", "TCP", "shop", ["198.51.100.0/24"]), publicPort: 30306 },
            exposure("udp", "UDP", "media", ["203.0.113.7"]),
            { ...exposure("udp-mysql", "UDP", "shop", ["198.51.100.0/24"]), publicPort: 30306 },
        ]);
        mocks.appFindMany.mockResolvedValue([
            {
                name: "shop",
                appType: "MYSQL",
                connectionPooling: false,
                environment: { name: "Production" },
                publicPorts: [{ publicPort: 30306 }],
            },
        ]);
        const view = await securityPolicyService.getView("compute-1");
        expect(
            view.rules
                .filter(({ locked }) => locked)
                .map(({ id, protocols, ports, source }) => ({ id, protocols, ports, source })),
        ).toEqual([
            { id: "web-traffic", protocols: "TCP", ports: "80, 443", source: null },
            { id: "exposure-udp", protocols: "UDP", ports: "30882", source: "203.0.113.7" },
            { id: "exposure-udp-mysql", protocols: "UDP", ports: "30306", source: "198.51.100.0/24" },
            { id: "database-30306", protocols: "TCP", ports: "30306", source: "198.51.100.0/24" },
        ]);
    });

    it("lists an exposure on every port of the range, for both protocols, each with its own App's addresses", async () => {
        mocks.computeFindUniqueOrThrow.mockResolvedValue({ generation: 1 });
        mocks.nodeFindMany.mockResolvedValue([]);
        const ports = Array.from({ length: 2768 }, (_, index) => 30000 + index);
        const address = (protocol: string, port: number) =>
            `${protocol === "TCP" ? 10 : 11}.0.${port >> 8}.${port & 255}`;
        mocks.exposureFindMany.mockResolvedValue(
            ["TCP", "UDP"].flatMap((protocol) =>
                ports.map((port) => ({
                    ...exposure(`${protocol}-${port}`, protocol, `app-${port}`, [address(protocol, port)]),
                    publicPort: port,
                })),
            ),
        );
        const view = await securityPolicyService.getView("compute-1");
        const exposures = view.rules.filter(({ id }) => id.startsWith("exposure-"));
        expect(exposures).toHaveLength(2 * 2768);
        for (const rule of exposures) {
            const [protocol, port] = rule.id.slice("exposure-".length).split("-");
            expect(rule).toMatchObject({ protocols: protocol, ports: port, source: address(protocol, Number(port)) });
        }
    });
});

describe("changes", () => {
    it("saves a lockdown and wakes every active Server", async () => {
        await securityPolicyService.setLockdown("compute-1", "STRICT");
        expect(mocks.policyUpdate).toHaveBeenCalledWith({
            where: { computeId: "compute-1" },
            data: { lockdown: "STRICT" },
        });
        expect(mocks.signalNodeWork.mock.calls).toEqual([["node-1"], ["node-2"]]);
        await expect(securityPolicyService.setLockdown("compute-1", "LOOSE" as never)).rejects.toThrow();
    });

    it("re-applies by moving the revision", async () => {
        await securityPolicyService.reapply("compute-1");
        expect(mocks.policyUpdate).toHaveBeenCalledWith({
            where: { computeId: "compute-1" },
            data: { reappliedAt: expect.any(Date) },
        });
        expect(mocks.signalNodeWork).toHaveBeenCalledTimes(2);
    });

    it("adds a rule for every Server or for one of the Compute's Servers", async () => {
        await securityPolicyService.addRule("compute-1", {
            ports: " 30000-30100 ",
            protocol: "UDP",
            source: "",
            nodeId: "",
            keepOpen: "ALWAYS",
        });
        expect(mocks.ruleFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { computeId: "compute-1", OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] },
            }),
        );
        expect(mocks.ruleCreate).toHaveBeenCalledWith({
            data: {
                computeId: "compute-1",
                protocol: "UDP",
                portStart: 30000,
                portEnd: 30100,
                source: null,
                nodeId: null,
                description: "",
                expiresAt: null,
            },
        });
        expect(mocks.signalNodeWork).toHaveBeenCalledTimes(2);

        mocks.nodeFindFirst.mockResolvedValue({ id: "node-2" });
        await securityPolicyService.addRule("compute-1", {
            ports: "5432",
            protocol: "TCP",
            source: "203.0.113.7",
            nodeId: "node-2",
            description: "Office",
            keepOpen: "ALWAYS",
        });
        expect(mocks.nodeFindFirst).toHaveBeenCalledWith({
            where: { id: "node-2", computeId: "compute-1", status: "ACTIVE" },
            select: { id: true },
        });
        expect(mocks.ruleCreate).toHaveBeenLastCalledWith({
            data: expect.objectContaining({ source: "203.0.113.7", nodeId: "node-2", description: "Office" }),
        });
    });

    it("closes a temporary rule after the hour, day or week it was opened for", async () => {
        vi.useFakeTimers({ now: new Date("2026-10-23T12:00:00Z"), toFake: ["Date"] });
        try {
            for (const [keepOpen, expiresAt] of [
                ["HOUR", "2026-10-23T13:00:00.000Z"],
                ["DAY", "2026-10-24T12:00:00.000Z"],
                ["WEEK", "2026-10-30T12:00:00.000Z"],
            ] as const) {
                const added = await securityPolicyService.addRule("compute-1", {
                    ports: "22",
                    protocol: "TCP",
                    keepOpen,
                });
                expect(mocks.ruleCreate.mock.lastCall?.[0].data.expiresAt.toISOString()).toBe(expiresAt);
                expect(added.expiresAt?.toISOString()).toBe(expiresAt);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it("refuses an invalid rule, a foreign Server, a duplicate, and more than 200 rules", async () => {
        await expect(
            securityPolicyService.addRule("compute-1", { ports: "443", protocol: "TCP", keepOpen: "ALWAYS" }),
        ).rejects.toThrow();

        mocks.nodeFindFirst.mockResolvedValue(null);
        await expect(
            securityPolicyService.addRule("compute-1", {
                ports: "8080",
                protocol: "TCP",
                nodeId: "other",
                keepOpen: "ALWAYS",
            }),
        ).rejects.toThrow("That Server is not part of this Compute.");

        mocks.ruleFindMany.mockResolvedValue([
            { protocol: "TCP", portStart: 22, portEnd: 22, source: null, nodeId: null },
        ]);
        await expect(
            securityPolicyService.addRule("compute-1", { ports: "22", protocol: "TCP", keepOpen: "ALWAYS" }),
        ).rejects.toThrow("This rule already exists.");
        await securityPolicyService.addRule("compute-1", { ports: "22", protocol: "UDP", keepOpen: "ALWAYS" });
        expect(mocks.ruleCreate).toHaveBeenCalledTimes(1);

        mocks.ruleFindMany.mockResolvedValue(Array.from({ length: 200 }, () => ({})));
        await expect(
            securityPolicyService.addRule("compute-1", { ports: "9", protocol: "TCP", keepOpen: "ALWAYS" }),
        ).rejects.toThrow("A Compute can have up to 200 firewall rules.");
    });

    it("removes only a rule of this Compute and returns what it opened", async () => {
        const rule = {
            protocol: "TCP",
            portStart: 22,
            portEnd: 22,
            source: "203.0.113.4",
            description: "Office",
            expiresAt: null,
            node: { id: "node-1", name: "test-bed-1" },
        };
        mocks.ruleDelete
            .mockResolvedValueOnce(rule)
            .mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "P2025" }))
            .mockRejectedValueOnce(new Error("database down"));
        await expect(securityPolicyService.deleteRule("compute-1", "rule-1")).resolves.toEqual(rule);
        expect(mocks.ruleDelete).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "rule-1", computeId: "compute-1" } }),
        );
        expect(mocks.signalNodeWork).toHaveBeenCalledTimes(2);
        await expect(securityPolicyService.deleteRule("compute-1", "rule-9")).rejects.toThrow(
            "Firewall rule not found.",
        );
        await expect(securityPolicyService.deleteRule("compute-1", "rule-1")).rejects.toThrow("database down");
        expect(mocks.signalNodeWork).toHaveBeenCalledTimes(2);
    });
});

describe("deleteExpiredRules", () => {
    it("deletes rules that closed and wakes each of their Computes once", async () => {
        const now = new Date("2026-10-23T12:00:00Z");
        const rule = { protocol: "TCP", portStart: 22, portEnd: 22, source: "203.0.113.4", expiresAt: now };
        mocks.ruleFindMany.mockResolvedValue([
            { id: "rule-1", computeId: "compute-1", ...rule },
            { id: "rule-2", computeId: "compute-1", ...rule, portEnd: 23, source: null },
            { id: "rule-3", computeId: "compute-2", ...rule },
        ]);
        mocks.nodeFindMany.mockImplementation(async ({ where }: { where: { computeId: string } }) =>
            where.computeId === "compute-1" ? [{ id: "node-1" }, { id: "node-2" }] : [{ id: "node-3" }],
        );

        await securityPolicyService.deleteExpiredRules(now);

        expect(mocks.ruleFindMany).toHaveBeenCalledWith({
            where: { expiresAt: { lte: now } },
            select: {
                id: true,
                computeId: true,
                protocol: true,
                portStart: true,
                portEnd: true,
                source: true,
                expiresAt: true,
            },
        });
        expect(mocks.record).toHaveBeenCalledTimes(3);
        expect(mocks.record).toHaveBeenCalledWith({
            computeId: "compute-1",
            actor: { type: "SYSTEM" },
            action: "security.firewall.expire",
            summary: "Closed the temporary firewall rule TCP 22-23 to anyone",
            details: { ruleId: "rule-2", protocol: "TCP", portStart: 22, portEnd: 23, source: null, expiresAt: now },
        });
        expect(mocks.record.mock.calls[0][0].summary).toBe("Closed the temporary firewall rule TCP 22 to 203.0.113.4");
        // Only the rules it found: one added meanwhile, or extended by a new rule, stays.
        expect(mocks.ruleDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["rule-1", "rule-2", "rule-3"] } } });
        expect(mocks.nodeFindMany).toHaveBeenCalledTimes(2);
        expect(mocks.signalNodeWork.mock.calls.flat().sort()).toEqual(["node-1", "node-2", "node-3"]);
    });

    it("does nothing while no rule has closed", async () => {
        await securityPolicyService.deleteExpiredRules();
        expect(mocks.ruleDeleteMany).not.toHaveBeenCalled();
        expect(mocks.signalNodeWork).not.toHaveBeenCalled();
    });
});

describe("recordApplied", () => {
    it("records the revision and what failed for a known Server only, and checks the Server again", async () => {
        mocks.authorize.mockResolvedValueOnce(undefined).mockResolvedValue({ id: "node-1" });
        await expect(recordApplied("bad", { revision: "rev", sshPasswordKept: false })).resolves.toBe(false);

        await recordApplied("good", {
            revision: "rev-1",
            error: "firewall: refused",
            sshPasswordKept: true,
        });
        await recordApplied("good", { revision: "rev-2", error: "", sshPasswordKept: false });

        expect(mocks.nodeUpdate.mock.calls.map(([call]) => call)).toEqual([
            {
                where: { id: "node-1" },
                data: {
                    securityFailedRevision: "rev-1",
                    securityFailedAt: expect.any(Date),
                    securityApplyError: "firewall: refused",
                    sshPasswordKept: true,
                    securityCheckRequestedAt: expect.any(Date),
                },
            },
            {
                where: { id: "node-1" },
                data: {
                    securityAppliedRevision: "rev-2",
                    securityAppliedAt: expect.any(Date),
                    securityFailedRevision: null,
                    securityFailedAt: null,
                    securityApplyError: null,
                    sshPasswordKept: false,
                    securityCheckRequestedAt: expect.any(Date),
                },
            },
        ]);
    });
});

describe("getView", () => {
    it("shows each Server's apply state and every rule, Fastploy's own first and locked", async () => {
        mocks.computeFindUniqueOrThrow.mockResolvedValue({ generation: 1 });
        mocks.exposureFindMany.mockResolvedValue([
            { id: "exposure-1", protocol: "TCP", publicPort: 30432, app: { name: "db", allowedAddresses: [] } },
            {
                id: "exposure-2",
                protocol: "TCP",
                publicPort: 30306,
                app: { name: "shop", allowedAddresses: ["203.0.113.7", "198.51.100.0/24"] },
            },
        ]);
        const database = (name: string, appType: string, publicPort?: number) => ({
            name,
            appType,
            connectionPooling: false,
            environment: { name: "Production" },
            publicPorts: publicPort ? [{ publicPort }] : [],
        });
        mocks.appFindMany.mockResolvedValue([database("docs", "MONGODB"), database("shop", "MYSQL", 30306)]);
        mocks.ruleFindMany.mockResolvedValue([
            rule(),
            rule({
                id: "rule-2",
                nodeId: "node-2",
                portStart: 9000,
                portEnd: 9010,
                source: "203.0.113.0/24",
                description: "",
                expiresAt: new Date("2026-10-23T13:00:00Z"),
                node: { name: "test-bed-2" },
            }),
        ]);
        mocks.nodeFindUnique.mockResolvedValue(node());
        const failedAt = new Date("2026-09-25T11:00:00Z");
        const current = (await securityPolicyService.desiredStateFor("node-1"))?.revision;
        mocks.nodeFindMany.mockResolvedValue([
            node({ id: "node-1", securityAppliedRevision: current, securityAppliedAt: reappliedAt }),
            node({
                id: "node-2",
                name: "test-bed-2",
                securityAppliedRevision: "older",
                securityFailedRevision: "old",
                securityApplyError: "old failure",
            }),
            node({
                id: "node-3",
                name: "c",
                securityAppliedRevision: "old",
                securityAppliedAt: reappliedAt,
                securityFailedRevision: current,
                securityFailedAt: failedAt,
                securityApplyError: "SSH: refused",
                sshPasswordKept: true,
            }),
            node({ id: "node-4", name: "d", agentVersion: "0.2.0" }),
        ]);

        const view = await securityPolicyService.getView("compute-1");

        expect(view.lockdown).toBe("STANDARD");
        expect(view.servers.map(({ nodeId, status, error }) => ({ nodeId, status, error }))).toEqual([
            { nodeId: "node-1", status: "APPLIED", error: null },
            { nodeId: "node-2", status: "APPLYING", error: null },
            { nodeId: "node-3", status: "FAILED", error: "SSH: refused" },
            { nodeId: "node-4", status: "UPDATE_AGENT", error: null },
        ]);
        expect(view.servers[0].at).toBe(reappliedAt.toISOString());
        expect(view.servers[2].at).toBe(failedAt.toISOString());
        expect(view.servers[2].sshPasswordKept).toBe(true);
        expect(view.rules).toEqual([
            {
                id: "web-traffic",
                locked: true,
                label: "Web traffic",
                protocols: "TCP",
                ports: "80, 443",
                source: null,
                nodeId: null,
                serverName: null,
                expiresAt: null,
            },
            {
                id: "exposure-exposure-1",
                locked: true,
                label: "db · App public port",
                protocols: "TCP",
                ports: "30432",
                source: null,
                nodeId: null,
                serverName: null,
                expiresAt: null,
            },
            {
                id: "database-27017",
                locked: true,
                label: "Public MongoDB · docs (Production)",
                protocols: "TCP",
                ports: "27017",
                source: null,
                nodeId: null,
                serverName: null,
                expiresAt: null,
            },
            {
                id: "database-30306",
                locked: true,
                label: "Public MySQL · shop (Production)",
                protocols: "TCP",
                ports: "30306",
                source: "203.0.113.7, 198.51.100.0/24",
                nodeId: null,
                serverName: null,
                expiresAt: null,
            },
            {
                id: "rule-1",
                locked: false,
                label: "SSH",
                protocols: "TCP",
                ports: "22",
                source: null,
                nodeId: null,
                serverName: null,
                expiresAt: null,
            },
            {
                id: "rule-2",
                locked: false,
                label: "Custom rule",
                protocols: "TCP",
                ports: "9000-9010",
                source: "203.0.113.0/24",
                nodeId: "node-2",
                serverName: "test-bed-2",
                expiresAt: "2026-10-23T13:00:00.000Z",
            },
        ]);
        expect(view.serverOptions.map(({ id }) => id)).toEqual(["node-1", "node-2", "node-3", "node-4"]);
    });

    it("has no private network rule on an existing network", async () => {
        mocks.computeFindUniqueOrThrow.mockResolvedValue({ generation: 1 });
        mocks.nodeFindMany.mockResolvedValue([]);
        const view = await securityPolicyService.getView("compute-1");
        expect(view.rules.map(({ id }) => id)).toEqual(["web-traffic"]);
    });
});
