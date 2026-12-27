import { freePrivateAddresses, type NetPlanReplica, type NetPlanRules, networkPlan } from "./network-plan.utils";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 12, minute));
const rules: NetPlanRules = {
    inbound: "ALLOW_ALL",
    outbound: "ALLOW_ALL",
    peers: null,
    ports: [],
    proxyPorts: [],
    pooler: null,
};
const apps = [
    { id: "web", environmentId: "prod", address: "10.43.0.10", rules },
    { id: "db", environmentId: "prod", address: "10.43.0.2", rules },
    { id: "web-42", environmentId: "pr-42", address: "10.43.1.1", rules },
];
const ready = (appId: string, address: string): NetPlanReplica => ({
    appId,
    address,
    ready: true,
    desiredState: "RUN",
});

describe("networkPlan", () => {
    it("gives every App svc-<appId> and its Stack aliases in its Environment, ordered by address", () => {
        const { document } = networkPlan(
            apps,
            [
                { appId: "web", name: "web", createdAt: at(1) },
                { appId: "db", name: "DB", createdAt: at(1) },
                { appId: "web-42", name: "web", createdAt: at(2) },
            ],
            [],
        );
        expect(document.addresses).toEqual([
            { address: "10.43.0.2", app: "db", environment: "prod", names: ["db", "svc-db"], endpoints: [] },
            { address: "10.43.0.10", app: "web", environment: "prod", names: ["svc-web", "web"], endpoints: [] },
            {
                address: "10.43.1.1",
                app: "web-42",
                environment: "pr-42",
                names: ["svc-web-42", "web"],
                endpoints: [],
            },
        ]);
    });

    it("names each App by its own name after every Stack alias, so one that left its Stack keeps its name", () => {
        const { document } = networkPlan(
            [
                { ...apps[0], name: "Web" },
                { ...apps[1], name: "db" },
                { id: "api", environmentId: "prod", address: "10.43.0.11", name: "web", rules },
                { id: "admin", environmentId: "prod", address: "10.43.0.12", name: "Admin Panel", rules },
            ],
            [{ appId: "api", name: "web", createdAt: at(1) }],
            [],
        );
        expect(document.addresses.map(({ app, names }) => [app, names])).toEqual([
            ["db", ["db", "svc-db"]],
            ["web", ["svc-web"]],
            ["api", ["svc-api", "web"]],
            ["admin", ["svc-admin"]],
        ]);
    });

    it("leaves an alias with the App of the Stack that took it first, and drops names that are not DNS labels", () => {
        const { document } = networkPlan(
            apps,
            [
                { appId: "db", name: "web", createdAt: at(5) },
                { appId: "web", name: "web", createdAt: at(1) },
                { appId: "db", name: "svc-web", createdAt: at(6) },
                { appId: "db", name: "bad_name", createdAt: at(7) },
            ],
            [],
        );
        expect(document.addresses.map(({ app, names }) => [app, names])).toEqual([
            ["db", ["svc-db"]],
            ["web", ["svc-web", "web"]],
            ["web-42", ["svc-web-42"]],
        ]);
    });

    it("spreads over the ready Replicas meant to run only, each address once", () => {
        const { document } = networkPlan(
            apps,
            [],
            [
                ready("web", "10.42.2.3"),
                ready("web", "10.42.0.4"),
                ready("web", "10.42.0.4"),
                { appId: "web", address: "10.42.0.5", ready: false, desiredState: "RUN" },
                { appId: "web", address: "10.42.0.6", ready: true, desiredState: "DRAIN" },
                { appId: "web", address: null, ready: true, desiredState: "RUN" },
                ready("web-42", "10.42.0.9"),
            ],
        );
        expect(document.addresses.map(({ endpoints }) => endpoints)).toEqual([
            [],
            ["10.42.0.4", "10.42.2.3"],
            ["10.42.0.9"],
        ]);
    });

    it("keeps a database's one copy that answers its check too late, but none that never served or stops", () => {
        const late = { appId: "db", ready: false, desiredState: "RUN", servedSince: at(1) };
        const endpoints = (replicas: NetPlanReplica[]) =>
            networkPlan(apps, [], replicas).document.addresses[0]?.endpoints;

        expect(endpoints([{ ...late, address: "10.42.0.4" }])).toEqual(["10.42.0.4"]);
        expect(endpoints([{ ...late, address: "10.42.0.4" }, ready("db", "10.42.0.5")])).toEqual(["10.42.0.5"]);
        expect(endpoints([{ ...late, address: "10.42.0.4", servedSince: null }])).toEqual([]);
        expect(endpoints([{ ...late, address: "10.42.0.4", desiredState: "STOP" }])).toEqual([]);
    });

    it("gives the same state the same revision, and any change another", () => {
        const first = networkPlan(apps, [], [ready("web", "10.42.0.4")]);
        expect(networkPlan(apps.toReversed(), [], [ready("web", "10.42.0.4")]).revision).toBe(first.revision);
        expect(first.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(networkPlan(apps, [], []).revision).not.toBe(first.revision);
    });
});

describe("networkPlan's isolation", () => {
    it("keeps each App's peers to its own Environment, whatever the column says", () => {
        const { document } = networkPlan(
            [
                { ...apps[1], rules: { ...rules, inbound: "ENVIRONMENT_ONLY", peers: ["web-42", "web", "web"] } },
                apps[2],
            ],
            [],
            [],
        );
        expect(document.isolation.apps.map(({ app, peers }) => ({ app, peers }))).toEqual([
            { app: "db", peers: [] },
            { app: "web-42", peers: null },
        ]);
    });

    it("gives every container one identity, a Replica meant to run over a stopped one at the same address", () => {
        const { document } = networkPlan(
            apps,
            [],
            [
                { appId: "web", address: "10.42.0.4", ready: false, desiredState: "STOP" },
                { appId: "web-42", address: "10.42.0.4", ready: false, desiredState: "RUN" },
                { appId: "db", address: "10.42.0.3", ready: true, desiredState: "DRAIN" },
                { appId: "gone", address: "10.42.0.5", ready: true, desiredState: "RUN" },
                { appId: "web", address: null, ready: false, desiredState: "RUN" },
            ],
            { hosts: ["10.42.2.1", "10.42.0.1", "10.42.0.1"], registry: ["10.42.0.1:5000"], servers: [], moved: [] },
            [{ appId: "web", address: "10.42.0.7", role: "TASK" }],
        );
        expect(document.isolation.members).toEqual([
            { address: "10.42.0.3", app: "db", environment: "prod", role: "APP" },
            { address: "10.42.0.4", app: "web-42", environment: "pr-42", role: "APP" },
            { address: "10.42.0.7", app: "web", environment: "prod", role: "TASK" },
        ]);
        expect(document.isolation.hosts).toEqual(["10.42.0.1", "10.42.2.1"]);
        expect(document.isolation.registry).toEqual(["10.42.0.1:5000"]);
    });

    it("makes a WAL stream and a backup runner's task members of role BACKUP, which are no endpoint of the database", () => {
        const { document } = networkPlan(
            [apps[1]],
            [],
            [
                { appId: "db", address: "10.42.0.3", ready: true, desiredState: "RUN" },
                { appId: "db", address: "10.42.0.9", ready: true, desiredState: "RUN", role: "BACKUP" },
            ],
            undefined,
            [{ appId: "db", address: "10.42.0.10", role: "BACKUP" }],
        );
        expect(document.addresses).toEqual([
            { address: "10.43.0.2", app: "db", environment: "prod", names: ["svc-db"], endpoints: ["10.42.0.3"] },
        ]);
        expect(document.isolation.members).toEqual([
            { address: "10.42.0.3", app: "db", environment: "prod", role: "APP" },
            { address: "10.42.0.9", app: "db", environment: "prod", role: "BACKUP" },
            { address: "10.42.0.10", app: "db", environment: "prod", role: "BACKUP" },
        ]);
    });

    it("gives a pooled database's pooler its own address named svc-pgb-<appId>, which no alias takes", () => {
        const { document } = networkPlan(
            [{ ...apps[1], poolerAddress: "10.43.0.3" }],
            [{ appId: "db", name: "svc-pgb-db", createdAt: at(1) }],
            [{ appId: "db", address: "10.42.0.8", ready: true, desiredState: "RUN", role: "POOLER" }],
        );
        expect(document.addresses).toEqual([
            { address: "10.43.0.2", app: "db", environment: "prod", names: ["svc-db"], endpoints: [] },
            { address: "10.43.0.3", app: "db", environment: "prod", names: ["svc-pgb-db"], endpoints: ["10.42.0.8"] },
        ]);
        expect(document.isolation.members).toEqual([
            { address: "10.42.0.8", app: "db", environment: "prod", role: "POOLER" },
        ]);
    });
});

describe("networkPlan's TCP and UDP ports", () => {
    it("sends each App public port to its App's private address, ordered by number and TCP first", () => {
        const exposure = (publicPort: number, protocol: string, port: number, keepClientAddress = false) => ({
            publicPort,
            protocol,
            port,
            keepClientAddress,
        });
        const { document } = networkPlan(
            [
                { ...apps[0], exposures: [exposure(30882, "UDP", 7882, true), exposure(30882, "TCP", 7881)] },
                { ...apps[2], exposures: [exposure(10001, "TCP", 25)] },
            ],
            [],
            [],
        );
        expect(document.ports).toEqual([
            { port: 10001, protocol: "TCP", address: "10.43.1.1", target: 25, keepClientAddress: false },
            { port: 30882, protocol: "TCP", address: "10.43.0.10", target: 7881, keepClientAddress: false },
            { port: 30882, protocol: "UDP", address: "10.43.0.10", target: 7882, keepClientAddress: true },
        ]);
    });
});

describe("networkPlan's lease", () => {
    it("lists the Compute's Servers with the Apps role and a wg0 address, and the moved workloads, each sorted", () => {
        const servers = [
            { id: "c", roles: ["general"], meshAddress: "10.192.37.3/24" },
            { id: "a", roles: ["general", "build"], meshAddress: "10.192.37.1/24" },
            { id: "b", roles: ["build"], meshAddress: "10.192.37.2/24" },
            { id: "d", roles: ["general"], meshAddress: null },
        ];
        const moved = [
            { workload: "postgres:db", movedFrom: "a", epoch: 2 },
            { workload: "cron:backup", movedFrom: "c", epoch: 5 },
        ];
        const { document, revision } = networkPlan(apps, [], [], { hosts: [], registry: [], servers, moved });
        expect(document.servers).toEqual([
            { server: "a", address: "10.192.37.1" },
            { server: "c", address: "10.192.37.3" },
        ]);
        expect(document.moved).toEqual([
            { workload: "cron:backup", from: "c", epoch: 5 },
            { workload: "postgres:db", from: "a", epoch: 2 },
        ]);
        expect(
            networkPlan(apps, [], [], {
                hosts: [],
                registry: [],
                servers: servers.toReversed(),
                moved: moved.toReversed(),
            }).revision,
        ).toBe(revision);
        expect(networkPlan(apps, [], [], { hosts: [], registry: [], servers, moved: [] }).revision).not.toBe(revision);
        expect(networkPlan(apps, [], []).document).toMatchObject({ servers: [], moved: [] });
    });
});

describe("freePrivateAddresses", () => {
    it("answers the lowest addresses no App holds, from 10.43.0.1", () => {
        expect(freePrivateAddresses(["10.43.0.1", "10.43.0.3"], 3)).toEqual(["10.43.0.2", "10.43.0.4", "10.43.0.5"]);
        expect(freePrivateAddresses([], 1)).toEqual(["10.43.0.1"]);
    });

    it("crosses into the next /24 and stops before the range's last address", () => {
        const taken = Array.from({ length: 254 }, (_, index) => `10.43.0.${index + 1}`);
        expect(freePrivateAddresses(taken, 2)).toEqual(["10.43.0.255", "10.43.1.0"]);
        const all = freePrivateAddresses([], 70_000);
        expect(all).toHaveLength(65_534);
        expect(all.at(-1)).toBe("10.43.255.254");
    });
});
