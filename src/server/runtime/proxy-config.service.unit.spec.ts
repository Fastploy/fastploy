const mocks = vi.hoisted(() => ({
    appDomains: vi.fn(),
    databases: vi.fn(),
    updateServer: vi.fn(),
    findServer: vi.fn(),
    publish: vi.fn(),
    issuedFor: vi.fn(),
    blocking: vi.fn(),
    seal: vi.fn(),
    ownAddresses: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            appDomain: { findMany: mocks.appDomains },
            app: { findMany: mocks.databases },
            computeNode: { update: mocks.updateServer, findUniqueOrThrow: mocks.findServer },
        },
    },
}));
vi.mock("../compute/entrance.service", () => ({ default: { publish: mocks.publish } }));
vi.mock("../domains/certificate.service", async (importOriginal) => {
    const original = await importOriginal<typeof import("../domains/certificate.service")>();
    return { default: { issuedFor: mocks.issuedFor, keyOf: original.default.keyOf } };
});
vi.mock("../compute/traffic-blocking.service", () => ({ default: { desiredFor: mocks.blocking } }));
vi.mock("../compute/own-addresses.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../compute/own-addresses.utils")>()),
    ownAddresses: mocks.ownAddresses,
}));
vi.mock("../compute/age-seal.utils", () => ({ AgeSealUtils: { seal: mocks.seal } }));
vi.mock("../utils/cloudflare-ips.utils", () => ({
    currentCloudflareRanges: () => ({ ipv4: ["173.245.48.0/20"], ipv6: ["2400:cb00::/32"] }),
}));

import { CryptoUtils } from "../utils/crypto.utils";
import proxyConfigService from "./proxy-config.service";

const NOW = new Date("2026-12-05T12:00:00Z");
const server = {
    id: "server-1",
    computeId: "compute-1",
    sealingPublicKey: "age1recipient",
    roles: ["general", "ingress"],
    entranceAddress: "203.0.113.10",
    entranceLeftAt: null,
    capabilities: ["proxy", "proxy.stopped"],
};
const chain = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const app = {
    id: "4a3b2c1d-0e9f-4a8b-8c7d-6e5f4a3b2c1d",
    desiredState: "RUNNING",
    rateLimit: "OFF",
    rateLimitAverage: null,
    rateLimitPeriod: "SECOND",
    rateLimitBurst: null,
    rateLimitConcurrent: null,
    allowedAddresses: [],
    securityHeaders: true,
    healthChechHttpGetPath: "/up",
    replicaRows: [
        { address: "10.42.8.5", server: { name: "test-bed-2" } },
        { address: null, server: { name: "test-bed-1" } },
    ],
};
const route = (hostname: string, domain: { status: string } | null, unverifiedIn = "", routed = app) => ({
    id: "6f1c2a3b-4d5e-4f60-8a71-b2c3d4e5f607",
    hostname,
    pathPrefix: "/",
    port: 3000,
    cloudflareProxied: false,
    domain,
    unverifiedIn,
    app: routed,
});

beforeEach(() => {
    vi.resetAllMocks();
    mocks.blocking.mockResolvedValue({
        blocking: { countries: ["KP"], addresses: ["203.0.113.9"], countryRangesHash: "", exempt: [] },
        webSources: null,
    });
    mocks.issuedFor.mockResolvedValue([
        {
            id: "0a1b2c3d-0031-4000-8000-000000000031",
            names: ["*.acme.fastploy.app"],
            chain,
            fingerprint: "f".repeat(64),
            encryptedKey: CryptoUtils.encrypt("compute key"),
            computeWide: true,
        },
    ]);
    mocks.seal.mockReturnValue(Buffer.from("age-encryption.org/v1\nsealed"));
    mocks.publish.mockResolvedValue(undefined);
    mocks.findServer.mockResolvedValue({ computeId: "compute-1", proxyAppliedRevision: "sha256:before" });
    mocks.ownAddresses.mockResolvedValue(["10.42.0.0/16", "198.51.100.4"]);
    mocks.databases.mockResolvedValue([]);
});

describe("each Server's proxy document", () => {
    it("routes the Compute's verified hostnames to ready Replicas, the key sealed to the Server", async () => {
        mocks.appDomains.mockResolvedValue([
            route("web.acme.fastploy.app", null),
            route("pending.acme.fastploy.app", { status: "PENDING" }),
            route("reserved.acme.fastploy.app", { status: "VERIFIED" }, "org-1"),
        ]);
        const plan = await proxyConfigService.desiredFor(server, NOW);

        expect(mocks.appDomains).toHaveBeenCalledWith(
            // An App being deleted is left out: its domains leave the internet as its deletion starts.
            expect.objectContaining({
                where: { app: { environment: { computeId: "compute-1" }, deletionStatus: null } },
            }),
        );
        expect(mocks.blocking).toHaveBeenCalledWith("compute-1", new Date("2026-12-05T12:00:00Z"));
        expect(mocks.seal).not.toHaveBeenCalled();
        expect(plan?.payload()).toMatchObject({
            cloudflareRanges: ["173.245.48.0/20", "2400:cb00::/32"],
            defaultCertificate: "0a1b2c3d-0031-4000-8000-000000000031",
            certificates: [
                {
                    id: "0a1b2c3d-0031-4000-8000-000000000031",
                    chain,
                    sealedKey: Buffer.from("age-encryption.org/v1\nsealed").toString("base64"),
                },
            ],
            blocking: { countries: ["KP"], addresses: ["203.0.113.9"] },
            routes: [
                {
                    host: "web.acme.fastploy.app",
                    targets: [{ address: "10.42.8.5:3000", server: "test-bed-2" }],
                    healthCheck: { path: "/up" },
                    traffic: { securityHeaders: true },
                },
            ],
        });
        expect(mocks.seal).toHaveBeenCalledExactlyOnceWith("age1recipient", Buffer.from("compute key"));
        expect(plan?.fingerprints).toEqual(["f".repeat(64)]);
    });

    it("keeps a stopped App's domains routed, marked stopped, so visitors learn it is stopped", async () => {
        mocks.appDomains.mockResolvedValue([
            route("web.acme.fastploy.app", null, "", { ...app, desiredState: "STOPPED", replicaRows: [] }),
        ]);
        const plan = await proxyConfigService.desiredFor(server, NOW);
        expect(plan?.payload().routes).toEqual([
            expect.objectContaining({ host: "web.acme.fastploy.app", stopped: true, targets: [] }),
        ]);
        // An Agent that does not name proxy.stopped would refuse the key.
        const older = await proxyConfigService.desiredFor({ ...server, capabilities: ["proxy"] }, NOW);
        expect(older?.payload().routes[0]).not.toHaveProperty("stopped");
    });

    it("carries each App's traffic protection, its allowed addresses open to the Compute's own Apps and Servers", async () => {
        const protectedApp = {
            ...app,
            rateLimit: "CUSTOM",
            rateLimitAverage: 20,
            rateLimitPeriod: "MINUTE",
            rateLimitBurst: 40,
            rateLimitConcurrent: 5,
            allowedAddresses: ["203.0.113.0/24"],
            securityHeaders: false,
        };
        mocks.appDomains.mockResolvedValue([
            { ...route("web.acme.fastploy.app", null), app: protectedApp },
            { ...route("open.acme.fastploy.app", null), id: "open-route" },
        ]);

        const plan = await proxyConfigService.desiredFor(server, NOW);

        expect(mocks.ownAddresses).toHaveBeenCalledWith("compute-1");
        expect(plan?.payload().routes.map(({ host, traffic }) => ({ host, traffic }))).toEqual([
            { host: "open.acme.fastploy.app", traffic: { allowedAddresses: [], limit: null, securityHeaders: true } },
            {
                host: "web.acme.fastploy.app",
                traffic: {
                    allowedAddresses: ["10.42.0.0/16", "198.51.100.4", "203.0.113.0/24"],
                    limit: { average: 20, periodSeconds: 60, burst: 40, concurrent: 5 },
                    securityHeaders: false,
                },
            },
        ]);
    });

    it("routes a public database by name on its shared port, its allowed addresses open to the Compute's own", async () => {
        mocks.appDomains.mockResolvedValue([]);
        mocks.databases.mockResolvedValue([
            {
                id: app.id,
                appType: "POSTGRES",
                publicDomain: "orders.acme.fastploy.app",
                connectionPooling: false,
                allowedAddresses: ["203.0.113.0/24"],
                appPorts: [{ port: 5432 }],
                publicPorts: [],
                replicaRows: [
                    { role: "APP", address: "10.42.8.6", server: { name: "test-bed-2" } },
                    { role: "APP", address: null, server: { name: "test-bed-1" } },
                ],
            },
        ]);

        const plan = await proxyConfigService.desiredFor(server, NOW);

        expect(mocks.databases).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    environment: { computeId: "compute-1" },
                    publicDomain: { not: null },
                }),
            }),
        );
        expect(plan?.payload().tcpRoutes).toEqual([
            expect.objectContaining({
                protocol: "tls",
                port: 5432,
                host: "orders.acme.fastploy.app",
                targets: [{ address: "10.42.8.6:5432", server: "test-bed-2" }],
                allowedAddresses: ["10.42.0.0/16", "198.51.100.4", "203.0.113.0/24"],
            }),
        ]);
    });

    it("is none for a Server without a sealing key, which could open no certificate", async () => {
        expect(await proxyConfigService.desiredFor({ ...server, sealingPublicKey: null })).toBeUndefined();
        expect(mocks.appDomains).not.toHaveBeenCalled();
    });

    it("keeps serving the domains after the Web traffic role went, until resolvers forgot the Server", async () => {
        mocks.appDomains.mockResolvedValue([route("web.acme.fastploy.app", null)]);
        const leaving = {
            ...server,
            roles: ["general"],
            entranceAddress: null,
            entranceLeftAt: new Date(NOW.getTime() - 60_000),
        };

        const serving = await proxyConfigService.desiredFor(leaving, NOW);
        const drained = await proxyConfigService.desiredFor(leaving, new Date(NOW.getTime() + 30_000));

        expect(serving?.payload().routes.map(({ host }) => host)).toEqual(["web.acme.fastploy.app"]);
        expect(drained?.payload().routes).toEqual([]);
        expect(mocks.appDomains).toHaveBeenCalledTimes(1);
        expect(drained?.revision).not.toBe(serving?.revision);
    });

    it("records the revision a Server applied with the certificates it installed", async () => {
        await proxyConfigService.recordApplied("server-1", "sha256:abc", ["f".repeat(64)]);
        expect(mocks.updateServer).toHaveBeenCalledWith({
            where: { id: "server-1" },
            data: { proxyAppliedRevision: "sha256:abc", proxyCertificates: ["f".repeat(64)] },
        });
        expect(mocks.publish).not.toHaveBeenCalled();
    });

    it("publishes the Compute's entrances when a Server applied its first document", async () => {
        mocks.findServer.mockResolvedValue({ computeId: "compute-1", proxyAppliedRevision: null });

        await proxyConfigService.recordApplied("server-1", "sha256:abc", []);

        expect(mocks.publish).toHaveBeenCalledWith("compute-1");
    });
});
