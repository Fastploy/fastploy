const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    child: vi.fn(),
    savePort: vi.fn(),
    deletePort: vi.fn(),
    saveExposure: vi.fn(),
    deleteExposure: vi.fn(),
    saveBasicAuth: vi.fn(),
    deleteBasicAuth: vi.fn(),
    save: vi.fn(),
    getAccess: vi.fn(),
    recordAccess: vi.fn(),
    applyAccess: vi.fn(),
    findApp: vi.fn(),
    addresses: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            appPort: { findFirst: mocks.child },
            appPublicPort: { findFirst: mocks.child },
            appBasicAuth: { findFirst: mocks.child },
            app: { findUniqueOrThrow: mocks.findApp },
        },
    },
}));
vi.mock("@/server/apps/app.service", () => ({
    default: {
        savePort: mocks.savePort,
        deletePortById: mocks.deletePort,
        savePublicPort: mocks.saveExposure,
        deletePublicPortById: mocks.deleteExposure,
        saveBasicAuth: mocks.saveBasicAuth,
        deleteBasicAuthById: mocks.deleteBasicAuth,
        save: mocks.save,
        getAccess: mocks.getAccess,
        recordAccessChanges: mocks.recordAccess,
        applyAccess: mocks.applyAccess,
    },
}));
vi.mock("@/server/apps/exposure-address.service", () => ({ default: { forApps: mocks.addresses } }));

import { appNetworkingRoutes } from "./app-networking.routes";
import { appRoutesUnderTest } from "./app-routes-test.utils";

const APP = "demo-app";
const call = appRoutesUnderTest(appNetworkingRoutes);

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { app: { id: APP } }, subject: {} });
    mocks.child.mockResolvedValue({ id: "child-1" });
    mocks.getAccess.mockResolvedValue({ protection: "NONE" });
});

describe("ports", () => {
    it("adds a port, changes one of the App's own, and refuses another App's", async () => {
        expect((await call("POST", `/apps/${APP}/ports`, { port: "8080" })).status).toBe(200);
        expect(mocks.savePort).toHaveBeenLastCalledWith({ port: 8080, protocol: "TCP", id: undefined, appId: APP });
        expect(mocks.child).not.toHaveBeenCalled();

        await call("POST", `/apps/${APP}/ports`, { id: "child-1", port: 9090, protocol: "UDP" });
        expect(mocks.child).toHaveBeenCalledWith({ where: { id: "child-1", appId: APP }, select: { id: true } });
        expect(mocks.savePort).toHaveBeenLastCalledWith({ port: 9090, protocol: "UDP", id: "child-1", appId: APP });

        mocks.child.mockResolvedValueOnce(null);
        expect((await call("POST", `/apps/${APP}/ports`, { id: "foreign", port: 9090 })).status).toBe(404);
        expect(mocks.savePort).toHaveBeenCalledTimes(2);
    });

    it("refuses a port that is not a number", async () => {
        expect((await call("POST", `/apps/${APP}/ports`, { port: "http" })).status).toBe(422);
    });

    it("removes a port and a TCP/UDP port by their IDs", async () => {
        expect((await call("DELETE", `/apps/${APP}/ports/port-1`)).status).toBe(200);
        expect(mocks.deletePort).toHaveBeenCalledWith("port-1");
        expect((await call("DELETE", `/apps/${APP}/public-ports/exposure-1`)).status).toBe(200);
        expect(mocks.deleteExposure).toHaveBeenCalledWith("exposure-1");
    });

    it("opens a TCP/UDP port, refusing another App's", async () => {
        const exposure = { port: 25565, publicPort: 30566 };
        expect((await call("POST", `/apps/${APP}/public-ports`, exposure)).status).toBe(200);
        expect(mocks.saveExposure).toHaveBeenCalledWith(expect.objectContaining({ ...exposure, appId: APP }));
        mocks.child.mockResolvedValueOnce(null);
        expect((await call("POST", `/apps/${APP}/public-ports`, { ...exposure, id: "foreign" })).status).toBe(404);
    });

    it("opens a TCP/UDP port without a public port, leaving the number to Fastploy, and refuses a reserved one", async () => {
        expect((await call("POST", `/apps/${APP}/public-ports`, { port: 7882, publicPort: "" })).status).toBe(200);
        expect(mocks.saveExposure).toHaveBeenLastCalledWith(
            expect.objectContaining({ port: 7882, publicPort: undefined, appId: APP }),
        );
        expect((await call("POST", `/apps/${APP}/public-ports`, { port: 7882, publicPort: 443 })).status).toBe(422);
    });

    it("lists where the App's TCP/UDP ports answer", async () => {
        const app = { id: APP, environmentId: "env", environment: { computeId: "c" }, publicPorts: [] };
        mocks.findApp.mockResolvedValue(app);
        const live = { url: "udp://198.51.100.1:30882", status: "ACTIVE", message: null, pending: false };
        mocks.addresses.mockResolvedValue(new Map([[APP, [live]]]));
        const response = await call("GET", `/apps/${APP}/port-addresses`);
        expect(response.status).toBe(200);
        expect(response.body).toEqual([live]);
        expect(mocks.addresses).toHaveBeenCalledWith([app]);
    });
});

describe("who reaches the App", () => {
    it("saves and removes a login, applying protection at once", async () => {
        const login = { username: "grace", password: "secret" };
        expect((await call("POST", `/apps/${APP}/basic-auth`, login)).status).toBe(200);
        expect(mocks.saveBasicAuth).toHaveBeenCalledWith({ ...login, id: undefined, appId: APP });
        expect((await call("DELETE", `/apps/${APP}/basic-auth/login-1`)).status).toBe(200);
        expect(mocks.deleteBasicAuth).toHaveBeenCalledWith("login-1");
        expect(mocks.applyAccess).toHaveBeenCalledTimes(2);
        expect(mocks.applyAccess).toHaveBeenCalledWith(APP);
    });

    it("refuses a login with a colon in its name", async () => {
        expect((await call("POST", `/apps/${APP}/basic-auth`, { username: "a:b", password: "x" })).status).toBe(422);
    });

    it("saves protection, records the change and applies it at once", async () => {
        expect((await call("POST", `/apps/${APP}/protection`, { protection: "TEAM" })).status).toBe(200);
        expect(mocks.save).toHaveBeenCalledWith({ id: APP, protection: "TEAM" });
        expect(mocks.recordAccess).toHaveBeenCalledWith(
            APP,
            { protection: "NONE" },
            expect.objectContaining({ type: "USER", userId: "user-1" }),
        );
        expect(mocks.applyAccess).toHaveBeenCalledWith(APP);
    });

    it("saves both traffic rules", async () => {
        const rules = { inboundTraffic: "ENVIRONMENT_ONLY", outboundTraffic: "ALLOW_ALL" };
        expect((await call("POST", `/apps/${APP}/traffic-rules`, rules)).status).toBe(200);
        expect(mocks.save).toHaveBeenCalledWith({ id: APP, ...rules });
    });

    it("saves traffic protection and applies it", async () => {
        expect((await call("POST", `/apps/${APP}/traffic-protection`, { securityHeaders: true })).status).toBe(200);
        expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ id: APP, securityHeaders: true }));
        expect(mocks.applyAccess).toHaveBeenCalledWith(APP);
    });
});
