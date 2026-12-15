const mocks = vi.hoisted(() => ({
    saveGit: vi.fn(),
    deleteGit: vi.fn(),
    installUrl: vi.fn(),
    saveRegistry: vi.fn(),
    deleteRegistry: vi.fn(),
    registries: vi.fn(),
    repositories: vi.fn(),
    tags: vi.fn(),
    inspect: vi.fn(),
    storageCredentials: vi.fn(),
    saveStorage: vi.fn(),
    deleteStorage: vi.fn(),
    testConnection: vi.fn(),
    createBucket: vi.fn(),
    saveR2: vi.fn(),
    deleteCreatedToken: vi.fn(),
    safeHostname: vi.fn(),
    resolve: vi.fn(),
    checkScoping: vi.fn(),
    renewCredentials: vi.fn(),
}));
vi.mock("@/server/connections/git-connection.service", () => ({
    default: { save: mocks.saveGit, deleteById: mocks.deleteGit },
}));
vi.mock("@/server/connections/github-app.service", () => ({ default: { createConnectUrl: mocks.installUrl } }));
vi.mock("@/server/connections/container-registry-connection.service", () => ({
    default: {
        save: mocks.saveRegistry,
        deleteById: mocks.deleteRegistry,
        getAll: mocks.registries,
        listRepositories: mocks.repositories,
    },
}));
vi.mock("@/server/deployments/image-pull.service", () => ({
    default: { listTags: mocks.tags, inspect: mocks.inspect },
}));
vi.mock("@/server/connections/object-storage-connection.service", () => ({
    default: { getCredentials: mocks.storageCredentials, save: mocks.saveStorage },
}));
vi.mock("@/server/connections/aws-s3.service", () => ({ default: { testConnection: mocks.testConnection } }));
vi.mock("@/server/compute/compute-storage.service", () => ({ default: { checkScoping: mocks.checkScoping } }));
vi.mock("@/server/compute/compute-credentials.service", () => ({ default: { renew: mocks.renewCredentials } }));
vi.mock("@/server/connections/r2-storage.service", () => ({
    default: {
        createBucket: mocks.createBucket,
        saveConnection: mocks.saveR2,
        deleteConnection: mocks.deleteStorage,
        deleteCreatedToken: mocks.deleteCreatedToken,
    },
}));
vi.mock("@/server/utils/outbound-hostname.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/utils/outbound-hostname.utils")>()),
    assertSafeOutboundHostname: mocks.safeHostname,
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve, consumedParams: () => [] }));

import { appApi, MEMBER } from "./app-api-test.utils";
import { connectionRoutes } from "./connections.routes";

const connectionId = "0f4f7a5e-7c1b-4e59-9d4a-3a3b0b1f2c11";
const storage = {
    name: "Backups",
    endpoint: "s3.eu-central-1.amazonaws.com",
    region: "eu-central-1",
    bucketName: "backups",
    usePathStyle: true,
    accessKeyId: "",
    secretKey: "",
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { row: { id: connectionId } }, subject: {} });
    mocks.renewCredentials.mockResolvedValue(undefined);
});

describe("Credentials on /api/app", () => {
    it("saves a Git Connection on its host, refusing a private one, and deletes one", async () => {
        const call = appApi(connectionRoutes);
        const body = { name: "GitLab", provider: "GITLAB", host: "https://gitlab.com/", username: "me", token: "t" };
        expect((await call("POST", "/git-connections", { body })).status).toBe(200);
        expect(mocks.saveGit).toHaveBeenCalledWith("org-1", expect.objectContaining({ host: "gitlab.com" }));
        expect((await call("POST", "/git-connections", { body: { ...body, host: "127.0.0.1" } })).status).toBe(400);
        await call("DELETE", `/git-connections/${connectionId}`);
        expect(mocks.deleteGit).toHaveBeenCalledWith("org-1", connectionId);
        mocks.installUrl.mockResolvedValue("https://github.com/login/oauth/authorize");
        expect((await call("POST", "/git-connections/github-install-url")).json.url).toContain("github.com");
        expect(mocks.installUrl).toHaveBeenCalledWith(
            "org-1",
            "user-1",
            "https://fastploy.example.com/api/v1/integrations/github/oauth/callback",
        );
    });

    it("saves a Container Registry with what the test said, and lets any member look images up", async () => {
        const saved = { id: "r1", name: "GHCR", provider: "GHCR", registryHost: "ghcr.io", createdAt: new Date(0) };
        mocks.saveRegistry.mockResolvedValue({
            message: "Container Registry saved",
            connection: { ...saved, username: "octo", password: "sealed" },
        });
        const body = { name: "GHCR", provider: "GHCR", registryHost: "ghcr.io", username: "octo", password: "p" };
        const admin = appApi(connectionRoutes);
        // The picker selects the connection it saved; its credentials stay on the server.
        expect((await admin("POST", "/registry-connections", { body })).json).toEqual({
            message: "Container Registry saved",
            connection: { ...saved, createdAt: new Date(0).toISOString() },
        });
        expect(mocks.safeHostname).toHaveBeenCalledWith("ghcr.io");

        const member = appApi(connectionRoutes, MEMBER);
        expect((await member("POST", "/registry-connections", { body })).status).toBe(403);
        mocks.registries.mockResolvedValue([
            {
                id: "r1",
                name: "GHCR",
                provider: "GHCR",
                registryHost: "ghcr.io",
                createdAt: new Date(0),
                password: "x",
            },
        ]);
        expect((await member("GET", "/registry-connections/choices")).json).toEqual([
            { id: "r1", name: "GHCR", provider: "GHCR", registryHost: "ghcr.io", createdAt: new Date(0).toISOString() },
        ]);
        mocks.repositories.mockResolvedValue(["ghcr.io/acme/web"]);
        await member("GET", "/registry-repositories", { query: { connectionId } });
        expect(mocks.repositories).toHaveBeenCalledWith("org-1", connectionId);
        mocks.tags.mockResolvedValue(["latest"]);
        await member("GET", "/image-tags", { query: { image: "ghcr.io/acme/web" } });
        expect(mocks.tags).toHaveBeenCalledWith("org-1", "ghcr.io/acme/web", null);
        mocks.inspect.mockResolvedValue({ connection: null, ports: [80], problem: null, message: null });
        await member("GET", "/image-inspection", { query: { image: "nginx", connectionId } });
        expect(mocks.inspect).toHaveBeenCalledWith("org-1", "nginx", connectionId);
    });

    it("tests storage before saving it, and says when new keys did not reach every copy", async () => {
        const call = appApi(connectionRoutes);
        expect((await call("POST", "/storage-connections", { body: storage })).json.detail).toBe(
            "Access key and secret key are required.",
        );
        mocks.saveStorage.mockResolvedValue({ id: connectionId });
        expect(
            (await call("POST", "/storage-connections", { body: { ...storage, accessKeyId: "a", secretKey: "s" } }))
                .json,
        ).toEqual({});
        expect(mocks.testConnection).toHaveBeenCalledWith(
            expect.objectContaining({ endpoint: "https://s3.eu-central-1.amazonaws.com", accessKeyId: "a" }),
        );
        expect(mocks.checkScoping).toHaveBeenCalledWith(
            {
                bucketName: "backups",
                endpoint: "https://s3.eu-central-1.amazonaws.com",
                region: "eu-central-1",
                usePathStyle: true,
                roleArn: null,
            },
            { accessKeyId: "a", secretAccessKey: "s" },
        );
        expect(mocks.renewCredentials).toHaveBeenCalledWith({ organizationId: "org-1" });
        mocks.checkScoping.mockRejectedValueOnce(new Error("The key cannot create federation tokens"));
        mocks.saveStorage.mockClear();
        await call("POST", "/storage-connections", { body: { ...storage, accessKeyId: "a", secretKey: "s" } });
        expect(mocks.saveStorage).not.toHaveBeenCalled();
        mocks.deleteStorage.mockResolvedValueOnce({ warning: "Delete the API token in Cloudflare yourself." });
        const deleted = await call("DELETE", `/storage-connections/${connectionId}`);
        expect(mocks.deleteStorage).toHaveBeenCalledWith("org-1", connectionId);
        expect(deleted.json).toEqual({ warning: "Delete the API token in Cloudflare yourself." });
    });

    it("deletes the R2 API token Fastploy created once keys pasted in its place are saved", async () => {
        const call = appApi(connectionRoutes);
        mocks.saveStorage.mockResolvedValue({ id: connectionId });
        const created = {
            ...storage,
            endpoint: "https://a1.r2.cloudflarestorage.com",
            accessKeyId: "created-token",
            secretKey: "secret",
            cloudflareTokenAccountId: "a1",
        };
        mocks.storageCredentials.mockResolvedValue(created);
        const edit = (accessKeyId: string) =>
            call("POST", "/storage-connections", {
                body: { ...storage, id: connectionId, endpoint: created.endpoint, accessKeyId, secretKey: "" },
            });
        // A rename keeps the keys, and so the token.
        expect((await edit("")).json).toEqual({});
        expect(mocks.deleteCreatedToken).not.toHaveBeenCalled();

        mocks.deleteCreatedToken.mockResolvedValueOnce(null);
        expect((await edit("pasted-key")).json).toEqual({});
        expect(mocks.deleteCreatedToken).toHaveBeenCalledWith("org-1", "backups", {
            accountId: "a1",
            tokenId: "created-token",
        });
        mocks.deleteCreatedToken.mockResolvedValueOnce("Delete the API token “Fastploy – backups” yourself.");
        expect((await edit("pasted-key")).json).toEqual({
            message: "Storage Connection saved. Delete the API token “Fastploy – backups” yourself.",
        });
    });

    it("creates an R2 bucket and saves its connection", async () => {
        const call = appApi(connectionRoutes);
        mocks.createBucket.mockResolvedValueOnce({ keys: "create" });
        const created = await call("POST", "/storage-connections/r2-bucket", {
            body: { accountId: "a1", bucketName: "acme-backups" },
        });
        expect(mocks.createBucket).toHaveBeenCalledWith("org-1", "a1", "acme-backups");
        expect(created.json).toEqual({ keys: "create" });
        const r2 = { accountId: "a1", bucketName: "acme-backups", name: "R2", token: "t".repeat(40) };
        await call("POST", "/storage-connections/r2", { body: r2 });
        expect(mocks.saveR2).toHaveBeenCalledWith("org-1", r2);
        // Without a token Fastploy creates the bucket's own.
        await call("POST", "/storage-connections/r2", { body: { ...r2, token: undefined } });
        expect(mocks.saveR2).toHaveBeenLastCalledWith("org-1", {
            accountId: "a1",
            bucketName: "acme-backups",
            name: "R2",
        });
    });
});
