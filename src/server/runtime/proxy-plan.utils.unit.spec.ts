import { proxyConfigZodModel } from "@/shared/agent-protocol/v1/proxy";
import { DEFAULT_TRAFFIC_SETTINGS } from "@/shared/model/traffic-protection.model";
import {
    type PlanCertificate,
    type PlanRoute,
    type PlanTcpRoute,
    type ProxyPlanInput,
    proxyPlan,
} from "./proxy-plan.utils";

const chain = (name: string) => `-----BEGIN CERTIFICATE-----\n${name}\n-----END CERTIFICATE-----\n`;
const compute: PlanCertificate = {
    id: "0a1b2c3d-0031-4000-8000-000000000031",
    names: ["*.acme.fastploy.app"],
    chain: chain("compute"),
    fingerprint: "c".repeat(64),
};
const domain: PlanCertificate = {
    id: "0a1b2c3d-0032-4000-8000-000000000032",
    names: ["*.example.com", "example.com"],
    chain: chain("domain"),
    fingerprint: "d".repeat(64),
};
const other: PlanCertificate = {
    id: "0a1b2c3d-0033-4000-8000-000000000033",
    names: ["*.unused.com", "unused.com"],
    chain: chain("other"),
    fingerprint: "e".repeat(64),
};

const route = (changes: Partial<PlanRoute>): PlanRoute => ({
    id: "6f1c2a3b-4d5e-4f60-8a71-b2c3d4e5f607",
    appId: "4a3b2c1d-0e9f-4a8b-8c7d-6e5f4a3b2c1d",
    hostname: "web.acme.fastploy.app",
    pathPrefix: "/",
    port: 3000,
    cloudflareProxied: false,
    stopped: false,
    traffic: DEFAULT_TRAFFIC_SETTINGS,
    protection: null,
    healthPath: null,
    replicas: [
        { address: "10.42.8.5", server: "test-bed-2" },
        { address: "10.42.6.12", server: "test-bed-1" },
    ],
    ...changes,
});

const database = (changes: Partial<PlanTcpRoute>): PlanTcpRoute => ({
    appId: "7b6a5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
    kind: "direct",
    protocol: "tls",
    port: 5432,
    hostname: "orders.acme.fastploy.app",
    targetPort: 5432,
    allowedAddresses: [],
    replicas: [{ address: "10.42.6.20", server: "test-bed-1" }],
    ...changes,
});

let sealed = 0;
const input = (changes: Partial<ProxyPlanInput> = {}): ProxyPlanInput => ({
    cloudflareRanges: ["2400:cb00::/32", "173.245.48.0/20", "173.245.48.0/20"],
    blocking: { countries: ["KP", "IR"], addresses: ["203.0.113.0/24"] },
    routes: [route({})],
    tcpRoutes: [],
    certificates: [domain, compute, other],
    defaultCertificateId: compute.id,
    tellsStopped: true,
    seal: (certificate) => `YWdlLWVuY3J5cHRpb24ub3JnL3Yx${certificate.fingerprint.slice(0, 4)}${sealed++}`,
    ...changes,
});

describe("proxyPlan", () => {
    it("routes every Route of the Compute to its Replicas on every Server, as a valid proxy document", () => {
        const plan = proxyPlan(input());
        const document = plan.payload();
        expect(proxyConfigZodModel.parse(document)).toEqual(document);
        expect(plan.payload()).toMatchObject({
            cloudflareRanges: ["173.245.48.0/20", "2400:cb00::/32"],
            defaultCertificate: compute.id,
            blocking: { countries: ["IR", "KP"], addresses: ["203.0.113.0/24"] },
            drainSeconds: 30,
            tcpRoutes: [],
        });
        expect(plan.payload().routes).toEqual([
            {
                id: "6f1c2a3b-4d5e-4f60-8a71-b2c3d4e5f607",
                app: "4a3b2c1d-0e9f-4a8b-8c7d-6e5f4a3b2c1d",
                host: "web.acme.fastploy.app",
                pathPrefix: "/",
                throughCloudflare: false,
                targets: [
                    { address: "10.42.6.12:3000", server: "test-bed-1" },
                    { address: "10.42.8.5:3000", server: "test-bed-2" },
                ],
                healthCheck: { path: null, port: null, intervalSeconds: 1, timeoutSeconds: 5 },
                traffic: { allowedAddresses: [], limit: null, securityHeaders: false },
                protection: null,
            },
        ]);
    });

    it("carries only the certificates the Routes need and the default, each sealed to the Server", () => {
        const plan = proxyPlan(input({ routes: [route({}), route({ hostname: "example.com", pathPrefix: "/api" })] }));
        expect(plan.payload().certificates.map(({ id }) => id)).toEqual([compute.id, domain.id]);
        expect(plan.payload().certificates[0]?.chain).toBe(compute.chain);
        expect(plan.payload().certificates[0]?.sealedKey).toMatch(/^YWdlLWVuY3J5cHRpb24ub3JnL3Yxcccc\d+$/);
        expect(plan.fingerprints).toEqual([compute.fingerprint, domain.fingerprint]);
    });

    it("leaves out a Route until a certificate for its hostname is issued, so 443 never serves it with another", () => {
        const deeper = route({ hostname: "api.eu.example.com" });
        const plan = proxyPlan(input({ routes: [route({}), deeper] }));
        expect(plan.payload().routes.map(({ host }) => host)).toEqual(["web.acme.fastploy.app"]);
        const issued = proxyPlan(
            input({
                routes: [route({}), deeper],
                certificates: [...input().certificates, { ...other, id: other.id, names: ["api.eu.example.com"] }],
            }),
        );
        expect(issued.payload().routes.map(({ host }) => host)).toEqual([
            "api.eu.example.com",
            "web.acme.fastploy.app",
        ]);
        const none = proxyPlan(input({ certificates: [] }));
        expect(none.payload()).toMatchObject({ routes: [], certificates: [], defaultCertificate: null });
    });

    it("keeps its revision while only the sealing differs, and changes it with anything served", () => {
        const first = proxyPlan(input());
        const again = proxyPlan(input({ routes: [route({ replicas: [...route({}).replicas].reverse() })] }));
        expect(again.payload().certificates[0]?.sealedKey).not.toBe(first.payload().certificates[0]?.sealedKey);
        expect(again.revision).toBe(first.revision);
        expect(first.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
        const renewed = proxyPlan(input({ certificates: [{ ...compute, fingerprint: "f".repeat(64) }] }));
        expect(renewed.revision).not.toBe(first.revision);
        const moved = proxyPlan(input({ routes: [route({ replicas: [{ address: "10.42.6.13", server: "a" }] })] }));
        expect(moved.revision).not.toBe(first.revision);
    });

    it("renders traffic protection, Cloudflare's proxying, the health check path and IPv6 targets", () => {
        const plan = proxyPlan(
            input({
                routes: [
                    route({
                        cloudflareProxied: true,
                        healthPath: "/up",
                        replicas: [{ address: "fd00::5", server: "s" }],
                        traffic: {
                            ...DEFAULT_TRAFFIC_SETTINGS,
                            rateLimit: "CUSTOM",
                            rateLimitAverage: 100,
                            rateLimitPeriod: "MINUTE",
                            allowedAddresses: ["198.51.100.0/24", "192.0.2.1"],
                            securityHeaders: true,
                        },
                    }),
                ],
            }),
        );
        expect(plan.payload().routes[0]).toMatchObject({
            throughCloudflare: true,
            targets: [{ address: "[fd00::5]:3000", server: "s" }],
            healthCheck: { path: "/up" },
            traffic: {
                allowedAddresses: ["192.0.2.1", "198.51.100.0/24"],
                limit: { average: 100, periodSeconds: 60, burst: 100, concurrent: null },
                securityHeaders: true,
            },
        });
        const normal = proxyPlan(
            input({ routes: [route({ traffic: { ...DEFAULT_TRAFFIC_SETTINGS, rateLimit: "NORMAL" } })] }),
        );
        expect(normal.payload().routes[0]?.traffic.limit).toEqual({
            average: 30,
            periodSeconds: 1,
            burst: 300,
            concurrent: 100,
        });
    });

    it("routes public databases by name on their shared ports, and MySQL through its gate on a port of its own", () => {
        const pooled = database({ kind: "pooled", port: 6543, targetPort: 6543, replicas: [] });
        const shop = database({
            appId: "8c7b6a5d-4e3f-4b2a-8d9c-8f7e6a5b4c3d",
            protocol: "mysql",
            port: 30306,
            hostname: "shop.acme.fastploy.app",
            targetPort: 3306,
            allowedAddresses: ["203.0.113.7", "10.42.0.0/16", "203.0.113.7"],
        });
        const plan = proxyPlan(input({ routes: [], tcpRoutes: [shop, pooled, database({})] }));
        const document = plan.payload();
        expect(proxyConfigZodModel.parse(document)).toEqual(document);
        expect(plan.payload().tcpRoutes).toEqual([
            {
                id: expect.any(String),
                app: "7b6a5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
                protocol: "tls",
                port: 5432,
                host: "orders.acme.fastploy.app",
                targets: [{ address: "10.42.6.20:5432", server: "test-bed-1" }],
                allowedAddresses: [],
            },
            expect.objectContaining({ protocol: "tls", port: 6543, targets: [] }),
            expect.objectContaining({
                protocol: "mysql",
                port: 30306,
                targets: [{ address: "10.42.6.20:3306", server: "test-bed-1" }],
                allowedAddresses: ["10.42.0.0/16", "203.0.113.7"],
            }),
        ]);
        const ids = plan.payload().tcpRoutes.map(({ id }) => id);
        expect(new Set(ids).size).toBe(3);
        expect(proxyPlan(input({ routes: [], tcpRoutes: [database({})] })).payload().tcpRoutes[0]?.id).toBe(ids[0]);
        expect(plan.payload().certificates.map(({ id }) => id)).toEqual([compute.id]);
    });

    it("leaves out a database's TLS route until its certificate is issued; a MySQL gate needs none", () => {
        const elsewhere = database({ hostname: "orders.other.app" });
        const gate = database({ protocol: "mysql", port: 30306, hostname: "shop.other.app" });
        const plan = proxyPlan(input({ routes: [], tcpRoutes: [elsewhere, gate], defaultCertificateId: null }));
        expect(plan.payload().tcpRoutes.map(({ host }) => host)).toEqual(["shop.other.app"]);
        expect(plan.payload().certificates).toEqual([]);
    });

    it("marks the Route of a stopped App, so its proxy says so, and changes the revision when it stops", () => {
        const running = proxyPlan(input());
        const stopped = proxyPlan(input({ routes: [route({ stopped: true, replicas: [] })] }));
        expect(proxyConfigZodModel.parse(stopped.payload()).routes[0]).toMatchObject({ stopped: true, targets: [] });
        expect(stopped.revision).not.toBe(running.revision);
    });

    it("sends stopped only to an Agent that names proxy.stopped, so an older one still decodes every document", () => {
        // An Agent released before proxy.stopped decodes routes strictly, without the key.
        const releasedRoute = proxyConfigZodModel.shape.routes.element.omit({ stopped: true }).strict();
        const stoppedRoute = route({ stopped: true, replicas: [] });
        for (const tellsStopped of [true, false]) {
            const running = proxyPlan(input({ tellsStopped }));
            expect(running.payload().routes[0]).not.toHaveProperty("stopped");
            expect(() => releasedRoute.parse(running.payload().routes[0])).not.toThrow();
        }
        // A running App's document is the same for both, with the same revision.
        expect(proxyPlan(input({ tellsStopped: false })).revision).toBe(proxyPlan(input()).revision);

        const older = proxyPlan(input({ tellsStopped: false, routes: [stoppedRoute] }));
        expect(older.payload().routes[0]).not.toHaveProperty("stopped");
        expect(() => releasedRoute.parse(older.payload().routes[0])).not.toThrow();
        const newer = proxyPlan(input({ routes: [stoppedRoute] }));
        expect(() => releasedRoute.parse(newer.payload().routes[0])).toThrow();
    });

    it("carries each App's protection, and changes the revision when it changes", () => {
        const password = {
            kind: "password" as const,
            logins: [{ username: "team", passwordHash: `$2b$10$${"a".repeat(53)}` }],
            verifyUrl: null,
            cookie: null,
        };
        const open = proxyPlan(input());
        const locked = proxyPlan(input({ routes: [route({ protection: password })] }));
        expect(open.payload().routes[0]?.protection).toBeNull();
        expect(locked.payload().routes[0]?.protection).toEqual(password);
        expect(proxyConfigZodModel.parse(locked.payload()).routes[0]?.protection).toEqual(password);
        expect(locked.revision).not.toBe(open.revision);
        const changed = proxyPlan(
            input({
                routes: [
                    route({
                        protection: {
                            ...password,
                            logins: [{ username: "team", passwordHash: `$2b$10$${"b".repeat(53)}` }],
                        },
                    }),
                ],
            }),
        );
        expect(changed.revision).not.toBe(locked.revision);
    });
});
