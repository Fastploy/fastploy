const mocks = vi.hoisted(() => ({
    slug: vi.fn(),
    gitConnections: vi.fn(),
    snapshot: vi.fn(),
    refresh: vi.fn(),
    removeInstallation: vi.fn(),
    registryConnections: vi.fn(),
    storageConnections: vi.fn(),
    backupsAvailable: vi.fn(),
    usage: vi.fn(),
    computeStorage: vi.fn(),
    cloudflareView: vi.fn(),
    startConnect: vi.fn(),
    disconnect: vi.fn(),
    disconnectAccount: vi.fn(),
    vaultView: vi.fn(),
    startInstall: vi.fn(),
    disconnectVault: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { organization: { findUniqueOrThrow: mocks.slug } } },
}));
vi.mock("@/server/adapters/github-app.adapter", () => ({ default: { isConfigured: () => true } }));
vi.mock("@/server/connections/git-connection.service", () => ({ default: { getAll: mocks.gitConnections } }));
vi.mock("@/server/connections/github-installation.service", () => ({
    default: { getSnapshot: mocks.snapshot, refresh: mocks.refresh, remove: mocks.removeInstallation },
}));
vi.mock("@/server/connections/container-registry-connection.service", () => ({
    default: { getAll: mocks.registryConnections },
}));
vi.mock("@/server/connections/object-storage-connection.service", () => ({
    default: { getAll: mocks.storageConnections },
}));
vi.mock("@/server/connections/fastploy-backups.service", () => ({
    default: { available: mocks.backupsAvailable, usage: mocks.usage },
}));
vi.mock("@/server/compute/compute-storage-usage.service", () => ({
    default: { forOrganization: mocks.computeStorage },
}));
vi.mock("@/server/connections/cloudflare-connection.service", () => ({
    default: {
        isAvailable: () => true,
        getView: mocks.cloudflareView,
        startConnect: mocks.startConnect,
        disconnect: mocks.disconnect,
        disconnectAccount: mocks.disconnectAccount,
    },
}));
vi.mock("@/server/connections/zeeli-vault-installation.service", () => ({
    default: { getView: mocks.vaultView, startInstall: mocks.startInstall, disconnect: mocks.disconnectVault },
}));

import { appApi, MEMBER, OWNER } from "./app-api-test.utils";
import { integrationRoutes } from "./integrations.routes";

beforeEach(() => vi.clearAllMocks());

describe("Integrations on /api/app", () => {
    it("reads the page without secrets, with a backup bucket named after the Organization", async () => {
        mocks.slug.mockResolvedValue({ slug: "acme" });
        mocks.gitConnections.mockResolvedValue([
            { id: "g1", name: "GitLab", provider: "GITLAB", host: "gitlab.com", username: "me", encryptedToken: null },
        ]);
        mocks.snapshot.mockResolvedValue([]);
        mocks.registryConnections.mockResolvedValue([]);
        mocks.storageConnections.mockResolvedValue([]);
        mocks.backupsAvailable.mockReturnValue(true);
        mocks.usage.mockResolvedValue({ usedBytes: 1, allowanceBytes: 10 });
        const kept = { computeName: "eu", storageConnectionId: null, imagesBytes: 2, walBytes: 3 };
        mocks.computeStorage.mockResolvedValue([{ computeId: "c1", ...kept }]);
        const { status, json } = await appApi(integrationRoutes)("GET", "/integrations");
        expect(status).toBe(200);
        expect(json).toMatchObject({
            backupBucket: "acme-backups",
            cloudflareAvailable: true,
            githubConfigured: true,
            backupsUsage: { usedBytes: 1, allowanceBytes: 10 },
        });
        expect(json.computeStorage).toEqual([kept]);
        expect(json.gitConnections).toEqual([
            { id: "g1", name: "GitLab", provider: "GITLAB", host: "gitlab.com", username: "me" },
        ]);
        expect((await appApi(integrationRoutes, MEMBER)("GET", "/integrations")).status).toBe(403);
    });

    it("reads Cloudflare and Zeeli Vault on their own", async () => {
        mocks.cloudflareView.mockResolvedValue({ available: true, connections: [] });
        mocks.vaultView.mockResolvedValue(null);
        const call = appApi(integrationRoutes);
        expect((await call("GET", "/integrations/cloudflare")).json).toEqual({ available: true, connections: [] });
        expect((await call("GET", "/integrations/zeeli-vault")).json).toBeNull();
    });

    it("refreshes and removes GitHub installations", async () => {
        mocks.refresh.mockResolvedValue([]);
        const call = appApi(integrationRoutes);
        expect((await call("POST", "/integrations/github/installations/refresh")).json).toEqual([]);
        await call("POST", "/integrations/github/installations/remove", { body: { id: "i1" } });
        expect(mocks.removeInstallation).toHaveBeenCalledWith("org-1", "i1");
        expect((await call("POST", "/integrations/github/installations/remove", { body: {} })).status).toBe(422);
    });

    it("starts connecting Cloudflare and Zeeli Vault, and disconnects a login, an account, or Vault", async () => {
        mocks.startConnect.mockResolvedValue("https://dash.cloudflare.test/consent");
        mocks.startInstall.mockResolvedValue("https://vault.test/install");
        mocks.disconnectVault.mockResolvedValue({ vaultError: "Vault refused." });
        const call = appApi(integrationRoutes);
        expect((await call("POST", "/integrations/cloudflare/connect", { body: {} })).json).toEqual({
            url: "https://dash.cloudflare.test/consent",
        });
        expect(mocks.startConnect).toHaveBeenCalledWith(OWNER, undefined);
        // Connecting from an App's Add custom domain comes back to that App, never to another origin.
        await call("POST", "/integrations/cloudflare/connect", { body: { returnTo: "/project/p/app/a?tab=settings" } });
        expect(mocks.startConnect).toHaveBeenLastCalledWith(OWNER, "/project/p/app/a?tab=settings");
        for (const returnTo of ["//evil.example", "https://evil.example/", "/\\evil.example"])
            expect((await call("POST", "/integrations/cloudflare/connect", { body: { returnTo } })).status).toBe(422);
        expect((await call("POST", "/integrations/zeeli-vault/install")).json).toEqual({
            url: "https://vault.test/install",
        });
        await call("POST", "/integrations/cloudflare/disconnect", { body: { connectionId: "c1" } });
        expect(mocks.disconnect).toHaveBeenCalledWith("org-1", "c1");
        await call("POST", "/integrations/cloudflare/disconnect", { body: { connectionId: "c1", accountId: "a1" } });
        expect(mocks.disconnectAccount).toHaveBeenCalledWith("org-1", "c1", "a1");
        expect((await call("POST", "/integrations/zeeli-vault/disconnect")).json).toEqual({
            vaultError: "Vault refused.",
        });
    });
});
