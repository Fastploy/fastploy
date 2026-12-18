import { createTestApp } from "@/__tests__/app-test.utils";
import { ZEELI_VAULT_PENDING_CHANGE } from "@/shared/model/zeeli-vault.model";
import { EnvVarUtils } from "../utils/env-var.utils";
import {
    appPendingChanges,
    changedVariableNames,
    pendingChangesNeedBuild,
    zeeliVaultValuesChanged,
} from "./app-pending-changes.utils";
import serviceVariablesService from "./service-variables.service";

const { findApps } = vi.hoisted(() => ({ findApps: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({ default: { client: { app: { findMany: findApps } } } }));

/** `${{service.NAME}}`, spelled out so it isn't mistaken for a template placeholder. */
const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

describe("pending App configuration", () => {
    it("identifies a new App without a deployment", () => {
        expect(appPendingChanges(createTestApp())).toEqual(["New App"]);
    });
    it("compares deployment fields without reporting metadata or live DNS status as changes", () => {
        const before = createTestApp();
        const after = {
            ...before,
            name: "Renamed",
            updatedAt: new Date(),
            project: { ...before.project, name: "Renamed project" },
        };
        expect(appPendingChanges(after, before)).toEqual([]);
        expect(appPendingChanges({ ...after, memoryLimit: 1234, variables: { TOKEN: "changed" } }, before)).toEqual([
            "Variables",
            "Scale",
        ]);
        const sharedChanged = { ...after, environment: { ...after.environment, sharedVariables: { A: "1" } } };
        expect(appPendingChanges(sharedChanged, before)).toEqual(["Variables"]);
    });
    it("reports nothing once a variable or setting is saved back to what the running Deployment has", () => {
        const before = createTestApp({
            variables: { A: "1", B: "2" },
            healthChechHttpGetPath: null,
            environment: { ...createTestApp().environment, sharedVariables: { X: "1", Y: "2" } },
        });
        // B deleted and added again with its old value, a path typed and cleared, shared variables saved reordered.
        const after = {
            ...before,
            variables: { B: "2", A: "1" },
            healthChechHttpGetPath: "",
            environment: { ...before.environment, sharedVariables: { Y: "2", X: "1" } },
        };
        expect(appPendingChanges(after, before)).toEqual([]);
        expect(appPendingChanges({ ...after, variables: { B: "2", A: "" } }, before)).toEqual(["Variables"]);
    });
    it("reports how a Replica stops and checks itself while starting, which a deploy applies", () => {
        const before = createTestApp();
        expect(appPendingChanges({ ...before, stopSignal: "SIGINT" }, before)).toEqual(["Container"]);
        expect(appPendingChanges({ ...before, stopGracePeriodSeconds: 90 }, before)).toEqual(["Container"]);
        expect(appPendingChanges({ ...before, healthCheckStartIntervalSeconds: 2 }, before)).toEqual(["Health Checks"]);
    });
    it("reports ports, direct access and traffic rules, which a deploy applies, but not hostnames or protection", () => {
        const now = new Date(0);
        const before = createTestApp({
            appPorts: [{ id: "p1", appId: "demo-app", port: 80, protocol: "TCP", createdAt: now, updatedAt: now }],
        });
        const route = { ...before.appPorts[0], hostname: "web.example.com" };
        expect(appPendingChanges({ ...before, domains: [route as never] }, before)).toEqual([]);
        expect(
            appPendingChanges(
                { ...before, appPorts: [...before.appPorts, { ...before.appPorts[0], id: "p2", port: 9000 }] },
                before,
            ),
        ).toEqual(["Networking"]);
        // TCP/UDP ports apply when saved, without a deploy.
        expect(
            appPendingChanges(
                {
                    ...before,
                    publicPorts: [
                        {
                            id: "e",
                            appId: "demo-app",
                            computeId: "c",
                            port: 80,
                            publicPort: 30080,
                            protocol: "TCP",
                            keepClientAddress: false,
                            createdAt: now,
                            updatedAt: now,
                        },
                    ],
                },
                before,
            ),
        ).toEqual([]);
        expect(
            appPendingChanges(
                {
                    ...before,
                    appBasicAuths: [
                        { id: "b", appId: "demo-app", username: "ada", password: "x", createdAt: now, updatedAt: now },
                    ],
                },
                before,
            ),
        ).toEqual([]);
        // Protection, its logins and traffic rules apply when saved.
        expect(appPendingChanges({ ...before, inboundTraffic: "DENY_ALL" }, before)).toEqual([]);
        expect(appPendingChanges({ ...before, protection: "TEAM" }, before)).toEqual([]);
    });
});

describe("values other Apps supply", () => {
    type Peer = { appType?: string; variables: Record<string, string>; ports?: number[] };
    /** The consumer as a Deployment snapshot reads it, with what its references resolve to in this Environment. */
    async function consumer(variables: Record<string, string>, peers: Record<string, Peer>) {
        findApps.mockResolvedValue(
            Object.entries(peers).map(([name, peer]) => ({
                id: `app-${name}`,
                name,
                appType: peer.appType ?? "APP",
                connectionPooling: false,
                startCommand: null,
                encryptedVariables: EnvVarUtils.encrypt(peer.variables),
                appPorts: (peer.ports ?? []).map((port) => ({ port, protocol: "TCP" })),
                domains: [],
                stackMemberships: [{ serviceName: name }],
            })),
        );
        const app = createTestApp({ variables });
        const serviceVariables = await serviceVariablesService.forReferences(
            serviceVariablesService.directory("env-1"),
            variables,
            {},
        );
        return { ...app, environment: { ...app.environment, serviceVariables } };
    }

    it("reports a changed value the App references, and no other value of that App", async () => {
        const variables = { CONFIG_VALUE: ref("peer.VALUE") };
        const delivered = await consumer(variables, { peer: { variables: { VALUE: "version-1", OTHER: "a" } } });
        const unrelated = await consumer(variables, { peer: { variables: { VALUE: "version-1", OTHER: "b" } } });
        const referenced = await consumer(variables, { peer: { variables: { VALUE: "version-2", OTHER: "a" } } });
        expect(appPendingChanges(unrelated, delivered)).toEqual([]);
        expect(appPendingChanges(referenced, delivered)).toEqual(["Variables"]);
        // Deploying the App delivers the new value, so its next Deployment's snapshot is the current one.
        expect(appPendingChanges(referenced, referenced)).toEqual([]);
        // A removed or renamed value fails the next Deployment, which says which reference broke.
        const removed = await consumer(variables, { peer: { variables: { OTHER: "a" } } });
        expect(appPendingChanges(removed, delivered)).toEqual(["Variables"]);
    });

    it("names the App's variables whose value a deploy changes, references read", async () => {
        const variables = { CONFIG_VALUE: ref("peer.VALUE"), MODE: "a", NODE_ENV: ref("environment.NODE_ENV") };
        const delivered = await consumer(variables, { peer: { variables: { VALUE: "version-1" } } });
        const referenced = await consumer(
            { ...variables, MODE: "b", ADDED: "1" },
            { peer: { variables: { VALUE: "version-2" } } },
        );
        expect(changedVariableNames(referenced, delivered)).toEqual(["CONFIG_VALUE", "MODE", "ADDED"]);
        const shared = { ...delivered, environment: { ...delivered.environment, sharedVariables: { NODE_ENV: "x" } } };
        expect(changedVariableNames(shared, delivered)).toEqual(["NODE_ENV"]);
        expect(changedVariableNames(delivered, delivered)).toEqual([]);
        // A new App has nothing running to compare with.
        expect(changedVariableNames(delivered)).toEqual([]);
    });

    it("reports a database's connection URL or port the App references", async () => {
        const db = (password: string, ports = [5432]) => ({
            appType: "POSTGRES",
            ports,
            variables: { POSTGRES_DB: "shop", POSTGRES_USER: "app", POSTGRES_PASSWORD: password },
        });
        const url = { DATABASE_URL: ref("db.DATABASE_URL") };
        const delivered = await consumer(url, { db: db("one") });
        expect(appPendingChanges(await consumer(url, { db: db("two") }), delivered)).toEqual(["Variables"]);
        expect(appPendingChanges(await consumer(url, { db: db("one") }), delivered)).toEqual([]);
        const port = { DB_PORT: ref("db.PORT") };
        const before = await consumer(port, { db: db("one") });
        // Its password is not what this App reads.
        expect(appPendingChanges(await consumer(port, { db: db("two") }), before)).toEqual([]);
        expect(appPendingChanges(await consumer(port, { db: db("one", [6432]) }), before)).toEqual(["Variables"]);
    });
});

describe("Zeeli Vault changes", () => {
    it("reports a changed Vault key selection", () => {
        const before = createTestApp();
        expect(appPendingChanges({ ...before, vaultSelection: "SELECTED", vaultKeys: ["A"] }, before)).toEqual([
            "Zeeli Vault variables",
        ]);
    });

    it("compares an applied Deployment's Vault hash with the App's current one", () => {
        const applied = { status: "APPLIED", vaultDigest: "old" };
        expect(zeeliVaultValuesChanged("new", applied)).toBe(true);
        expect(zeeliVaultValuesChanged("old", applied)).toBe(false);
        expect(zeeliVaultValuesChanged("new", { status: "APPLIED", vaultDigest: null })).toBe(true);
        expect(zeeliVaultValuesChanged(null, applied)).toBe(false);
        expect(zeeliVaultValuesChanged("new", { status: "BUILDING", vaultDigest: null })).toBe(false);
        // A rollout under way already read its values.
        expect(zeeliVaultValuesChanged("new", { status: "DEPLOYING", vaultDigest: "old" })).toBe(true);
        expect(zeeliVaultValuesChanged("new", null)).toBe(false);
    });
});

describe("whether pending changes need a build", () => {
    const built = createTestApp({
        sourceType: "GITHUB",
        variables: { NEXT_PUBLIC_API_URL: "https://api", DATABASE_URL: "postgres://one", SENTRY_TOKEN: "a" },
        buildVariableNames: ["SENTRY_TOKEN"],
    });
    const needsBuild = (current: typeof built, previous: typeof built | undefined = built) =>
        pendingChangesNeedBuild(appPendingChanges(current, previous), current, previous);

    it("deploys the image again when only a variable the running App reads changed", () => {
        expect(needsBuild({ ...built, variables: { ...built.variables, DATABASE_URL: "postgres://two" } })).toBe(false);
        expect(needsBuild({ ...built, replicas: 3 })).toBe(false);
    });

    it("builds when a build variable, the marked names, the source or build settings change", () => {
        expect(needsBuild({ ...built, variables: { ...built.variables, NEXT_PUBLIC_API_URL: "https://b" } })).toBe(
            true,
        );
        expect(needsBuild({ ...built, variables: { ...built.variables, SENTRY_TOKEN: "b" } })).toBe(true);
        expect(needsBuild({ ...built, buildVariableNames: ["DATABASE_URL", "SENTRY_TOKEN"] })).toBe(true);
        expect(needsBuild({ ...built, gitBranch: "next" })).toBe(true);
        expect(needsBuild({ ...built, dockerfilePath: "./web/Dockerfile" })).toBe(true);
        expect(pendingChangesNeedBuild(["New App"], built)).toBe(true);
    });

    it("builds after a Zeeli Vault change only when the build may read a Vault value", () => {
        const vaultChanged = [ZEELI_VAULT_PENDING_CHANGE];
        expect(pendingChangesNeedBuild(vaultChanged, built, built)).toBe(false);
        const marked = { ...built, buildVariableNames: ["STRIPE_KEY"] };
        expect(pendingChangesNeedBuild(vaultChanged, marked, marked)).toBe(true);
        const selected = { ...built, vaultSelection: "SELECTED", vaultKeys: ["VITE_KEY"] };
        expect(pendingChangesNeedBuild(vaultChanged, selected, selected)).toBe(true);
        const runtimeOnly = { ...built, vaultSelection: "SELECTED", vaultKeys: ["API_KEY"] };
        expect(pendingChangesNeedBuild(vaultChanged, runtimeOnly, runtimeOnly)).toBe(false);
    });

    it("never builds an App that runs an image", () => {
        expect(pendingChangesNeedBuild(["New App"], createTestApp())).toBe(false);
    });
});
