import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    member: vi.fn(),
    app: vi.fn(),
    updateApp: vi.fn(),
    exposures: vi.fn(),
    createExposure: vi.fn(),
    deleteExposures: vi.fn(),
    databases: vi.fn(),
    label: vi.fn(async () => "orders"),
    publish: vi.fn(),
    reconcilePooler: vi.fn(),
    signal: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            stackMember: { findFirst: mocks.member },
            app: { findUniqueOrThrow: mocks.app, update: mocks.updateApp, findMany: mocks.databases },
            appPublicPort: {
                findMany: mocks.exposures,
                create: mocks.createExposure,
                deleteMany: mocks.deleteExposures,
            },
        },
    },
}));
vi.mock("../domains/app-domain.service", () => ({ default: { availableGeneratedLabel: mocks.label } }));
vi.mock("../domains/generated-domain.service", () => ({
    default: { computeDomain: async () => "acme.fastploy.app" },
}));
vi.mock("../runtime/net-config.service", () => ({ default: { publishForEnvironment: mocks.publish } }));
vi.mock("./connection-pooler.service", () => ({ default: { reconcile: mocks.reconcilePooler } }));
vi.mock("../compute/security-policy.service", () => ({ signalCompute: mocks.signal }));

import publicDatabaseService from "./public-database.service";

const stored = (appType: string, publicDomain: string | null = null, type = "PRODUCTION") => ({
    id: "db-1",
    name: "orders",
    projectId: "project-1",
    appType,
    publicDomain,
    environment: { computeId: "compute-1", type, slug: type.toLowerCase() },
});
const database = (patch: Record<string, unknown> = {}) =>
    ({
        id: "db-1",
        appType: "POSTGRES",
        environmentId: "env-1",
        environment: { computeId: "compute-1" },
        publicDomain: "orders.acme.fastploy.app",
        connectionPooling: false,
        appPorts: [{ port: 5432 }],
        publicPorts: [],
        allowedAddresses: [],
        ...patch,
    }) as never;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.member.mockResolvedValue(null);
    mocks.exposures.mockResolvedValue([]);
});

describe("recording public access", () => {
    it("names the database below its Compute's domain and touches nothing else", async () => {
        mocks.app.mockResolvedValue(stored("POSTGRES"));
        await expect(publicDatabaseService.setPublicState("db-1", true)).resolves.toEqual({
            appType: "POSTGRES",
            computeId: "compute-1",
        });
        expect(mocks.label).toHaveBeenCalledWith("compute-1", "orders");
        mocks.app.mockResolvedValue(stored("POSTGRES", null, "STAGING"));
        await publicDatabaseService.setPublicState("db-1", true);
        expect(mocks.label).toHaveBeenLastCalledWith("compute-1", "orders", "staging");
        expect(mocks.updateApp).toHaveBeenCalledWith({
            where: { id: "db-1" },
            data: { publicDomain: "orders.acme.fastploy.app" },
        });
        expect(mocks.createExposure).not.toHaveBeenCalled();
        expect(mocks.publish).not.toHaveBeenCalled();
        expect(mocks.signal).not.toHaveBeenCalled();
    });

    it("gives MySQL the first free port, skipping one another App takes meanwhile", async () => {
        mocks.app.mockResolvedValue(stored("MYSQL"));
        mocks.exposures.mockResolvedValue([{ publicPort: 30306 }]);
        mocks.createExposure
            .mockRejectedValueOnce(
                new Prisma.PrismaClientKnownRequestError("taken", { code: "P2002", clientVersion: "7" }),
            )
            .mockResolvedValueOnce({});
        await publicDatabaseService.setPublicState("db-1", true);

        expect(mocks.createExposure.mock.calls.map(([call]) => call.data.publicPort)).toEqual([30307, 30308]);
        expect(mocks.createExposure).toHaveBeenLastCalledWith({
            data: { appId: "db-1", computeId: "compute-1", port: 3307, publicPort: 30308, protocol: "TCP" },
        });
    });

    it("closes MySQL's port with its address, and leaves its other exposures", async () => {
        mocks.app.mockResolvedValue(stored("MYSQL", "orders.acme.fastploy.app"));
        await publicDatabaseService.setPublicState("db-1", false);
        expect(mocks.updateApp).toHaveBeenCalledWith({ where: { id: "db-1" }, data: { publicDomain: null } });
        expect(mocks.deleteExposures).toHaveBeenCalledWith({ where: { appId: "db-1", port: 3307 } });
        expect(mocks.deleteExposures).toHaveBeenCalledBefore(mocks.updateApp);
    });

    it("records nothing new for the state a database has, yet hands it back to be applied again", async () => {
        mocks.app.mockResolvedValue(stored("POSTGRES", "orders.acme.fastploy.app"));
        await expect(publicDatabaseService.setPublicState("db-1", true)).resolves.toEqual({
            appType: "POSTGRES",
            computeId: "compute-1",
        });
        mocks.app.mockResolvedValue(stored("POSTGRES"));
        await expect(publicDatabaseService.setPublicState("db-1", false)).resolves.toEqual({
            appType: "POSTGRES",
            computeId: "compute-1",
        });
        expect(mocks.updateApp).not.toHaveBeenCalled();
        expect(mocks.label).not.toHaveBeenCalled();

        mocks.app.mockResolvedValue(stored("APP"));
        await expect(publicDatabaseService.setPublicState("db-1", true)).rejects.toThrow(
            "Only databases have public access.",
        );
    });

    it("keeps MySQL private while the Compute has no free port, and opens it on a retry once one is free", async () => {
        mocks.app.mockResolvedValue(stored("MYSQL"));
        const all = Array.from({ length: 65_535 - 30_306 + 1 }, (_, index) => ({
            appId: `other-${index}`,
            port: 3307,
            publicPort: 30_306 + index,
        }));
        mocks.exposures.mockResolvedValueOnce(all);
        await expect(publicDatabaseService.setPublicState("db-1", true)).rejects.toThrow(
            "This Compute has no free TCP port left for another public database.",
        );
        expect(mocks.updateApp).not.toHaveBeenCalled();

        mocks.exposures.mockResolvedValueOnce(all.slice(1));
        await publicDatabaseService.setPublicState("db-1", true);
        expect(mocks.createExposure).toHaveBeenCalledExactlyOnceWith({
            data: { appId: "db-1", computeId: "compute-1", port: 3307, publicPort: 30306, protocol: "TCP" },
        });
        expect(mocks.updateApp).toHaveBeenCalledWith({
            where: { id: "db-1" },
            data: { publicDomain: "orders.acme.fastploy.app" },
        });
    });

    it("gives one port and one address to MySQL however often, and however concurrently, it is opened", async () => {
        const app = stored("MYSQL");
        const exposures: { appId: string; port: number; publicPort: number }[] = [];
        mocks.app.mockImplementation(async () => structuredClone(app));
        mocks.exposures.mockImplementation(async () => [...exposures]);
        mocks.createExposure.mockImplementation(async ({ data }) => {
            // Another request's lookup and write may land in between without the per-App lock.
            await new Promise((resolve) => setTimeout(resolve, 5));
            exposures.push(data);
            return data;
        });
        mocks.updateApp.mockImplementation(async ({ data }) => Object.assign(app, data));

        await Promise.all([
            publicDatabaseService.setPublicState("db-1", true),
            publicDatabaseService.setPublicState("db-1", true),
        ]);
        await publicDatabaseService.setPublicState("db-1", true);

        expect(exposures).toEqual([
            { appId: "db-1", computeId: "compute-1", port: 3307, publicPort: 30306, protocol: "TCP" },
        ]);
        expect(mocks.updateApp).toHaveBeenCalledTimes(1);
        expect(app.publicDomain).toBe("orders.acme.fastploy.app");
        for (const mock of [mocks.app, mocks.exposures, mocks.createExposure, mocks.updateApp]) mock.mockReset();
    });

    it("leaves public access to fastploy.yaml when the file decides it", async () => {
        await expect(publicDatabaseService.assertEditable("db-1")).resolves.toBeUndefined();
        mocks.member.mockResolvedValue({
            managedFields: '["replicas"]',
            overriddenFields: "[]",
            stack: { name: "shop" },
        });
        await expect(publicDatabaseService.assertEditable("db-1")).resolves.toBeUndefined();
        mocks.member.mockResolvedValue({
            managedFields: '["publicAccess"]',
            overriddenFields: "[]",
            stack: { name: "shop" },
        });
        await expect(publicDatabaseService.assertEditable("db-1")).rejects.toThrow(
            "Public access is managed by fastploy.yaml in Stack shop. Change public in the file instead.",
        );
    });

    it("opens the database on the Compute at once: its pooler, then every Server's proxy and firewall", async () => {
        await publicDatabaseService.apply(database({ connectionPooling: true }));
        expect(mocks.reconcilePooler).toHaveBeenCalled();
        expect(mocks.publish).not.toHaveBeenCalled();
        expect(mocks.signal).toHaveBeenCalledWith("compute-1");
        expect(mocks.reconcilePooler).toHaveBeenCalledBefore(mocks.signal);
    });

    it("publishes net.config for another database, whose public port changes who it admits", async () => {
        await publicDatabaseService.apply(database({ appType: "MYSQL" }));
        expect(mocks.reconcilePooler).not.toHaveBeenCalled();
        expect(mocks.publish).toHaveBeenCalledWith("env-1");
        expect(mocks.signal).toHaveBeenCalledWith("compute-1");
    });
});

describe("addresses and connection strings", () => {
    it("answers on the shared port, or on MySQL's own, and nowhere while private", () => {
        expect(publicDatabaseService.endpoint(database({ connectionPooling: true }))).toEqual({
            hostname: "orders.acme.fastploy.app",
            port: 5432,
            pooledPort: 6543,
        });
        const exposures = [
            { port: 3306, publicPort: 30001 },
            { port: 3307, publicPort: 30306 },
        ];
        expect(publicDatabaseService.endpoint(database({ appType: "MYSQL", publicPorts: exposures }))).toEqual({
            hostname: "orders.acme.fastploy.app",
            port: 30306,
        });
        expect(publicDatabaseService.endpoint(database({ appType: "MYSQL" }))).toBeUndefined();
        expect(publicDatabaseService.endpoint(database({ publicDomain: null }))).toBeUndefined();
    });

    it("builds the strings from the database's credentials", () => {
        const redis = database({
            appType: "REDIS",
            appPorts: [{ port: 6379 }],
            entrypoint: "redis-server",
            startCommand: "--requirepass secret",
            variables: {},
        });
        expect(publicDatabaseService.connection(redis)).toEqual({
            hostname: "orders.acme.fastploy.app",
            port: 6379,
            urls: { direct: "rediss://default:secret@orders.acme.fastploy.app:6379" },
        });
        expect(publicDatabaseService.connection(database({ publicDomain: null }))).toBeUndefined();
    });
});
