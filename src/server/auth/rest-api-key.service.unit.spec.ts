import { ServiceException } from "@/shared/model/service.exception.model";
import restApiKeyService from "./rest-api-key.service";

const mocks = vi.hoisted(() => ({
    create: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    projectCount: vi.fn(),
    environments: vi.fn(),
    deleteMany: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            restApiKey: {
                create: mocks.create,
                findFirst: mocks.findFirst,
                update: mocks.update,
                deleteMany: mocks.deleteMany,
            },
            project: { count: mocks.projectCount },
            environment: { findMany: mocks.environments },
        },
    },
}));

const DAY = 24 * 60 * 60 * 1000;

describe("restApiKeyService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("BETTER_AUTH_SECRET", "test-secret");
        mocks.projectCount.mockResolvedValue(0);
        mocks.environments.mockResolvedValue([]);
    });

    it("deletes a key of the user only when its name was entered exactly", async () => {
        mocks.deleteMany.mockResolvedValueOnce({ count: 1 });
        await restApiKeyService.deleteByIdForUser("user-1", "org-1", "key-1", "CI deploy");
        expect(mocks.deleteMany).toHaveBeenCalledWith({
            where: { id: "key-1", userId: "user-1", organizationId: "org-1", name: "CI deploy" },
        });

        mocks.deleteMany.mockResolvedValueOnce({ count: 0 });
        await expect(restApiKeyService.deleteByIdForUser("user-1", "org-1", "key-1", "ci deploy")).rejects.toThrow(
            "No API key with that name. Enter its name exactly.",
        );
    });

    it("stores a limited key with the Projects of its Environments and returns the only readable copy", async () => {
        mocks.projectCount.mockResolvedValue(1);
        mocks.environments.mockResolvedValue([{ projectId: "p-2" }]);

        const raw = await restApiKeyService.create("user-1", "org-1", {
            name: "Factory",
            role: "DEPLOY",
            projectIds: ["p-1"],
            environmentIds: ["e-2"],
        });

        expect(raw).toMatch(/^[A-Za-z0-9_-]{64}$/);
        expect(mocks.environments).toHaveBeenCalledWith({
            where: { organizationId: "org-1", id: { in: ["e-2"] } },
            select: { projectId: true },
        });
        const data = mocks.create.mock.calls[0][0].data;
        expect(data).toMatchObject({
            userId: "user-1",
            organizationId: "org-1",
            name: "Factory",
            role: "DEPLOY",
            source: "SETTINGS",
            projectIds: ["p-1", "p-2"],
            environmentIds: ["e-2"],
            expiresAt: null,
        });
        expect(data.keyHash).not.toContain(raw);
    });

    it("refuses Projects or Environments of another Organization", async () => {
        await expect(restApiKeyService.create("user-1", "org-1", { name: "x", projectIds: ["other"] })).rejects.toThrow(
            new ServiceException("Choose Projects and Environments of this Organization."),
        );
        await expect(
            restApiKeyService.create("user-1", "org-1", { name: "x", environmentIds: ["other"] }),
        ).rejects.toThrow("Choose Projects and Environments of this Organization.");
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it("records the last use at most once an hour", async () => {
        const now = Date.now();
        mocks.findFirst.mockResolvedValueOnce({ id: "k-1", source: "SETTINGS", expiresAt: null, lastUsedAt: null });
        await restApiKeyService.resolveUserByRawApiKey("raw");
        expect(mocks.update).toHaveBeenCalledWith({ where: { id: "k-1" }, data: { lastUsedAt: expect.any(Date) } });

        mocks.update.mockClear();
        mocks.findFirst.mockResolvedValueOnce({
            id: "k-1",
            source: "SETTINGS",
            expiresAt: null,
            lastUsedAt: new Date(now - 10 * 60 * 1000),
        });
        await restApiKeyService.resolveUserByRawApiKey("raw");
        expect(mocks.update).not.toHaveBeenCalled();
    });

    it("records the User-Agent of the last use at once when another client or agent uses the key", async () => {
        const recent = { id: "k-1", source: "SETTINGS", expiresAt: null, lastUsedAt: new Date() };
        const agent = "fastploy-cli/0.18.0 (claude-code)";
        mocks.findFirst.mockResolvedValueOnce({ ...recent, lastUserAgent: "fastploy-cli/0.18.0 (ci)" });
        await restApiKeyService.resolveUserByRawApiKey("raw", agent);
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: "k-1" },
            data: { lastUsedAt: expect.any(Date), lastUserAgent: agent },
        });

        // The same client within the hour, or a request without a User-Agent, writes nothing.
        mocks.update.mockClear();
        mocks.findFirst.mockResolvedValueOnce({ ...recent, lastUserAgent: agent });
        await restApiKeyService.resolveUserByRawApiKey("raw", agent);
        mocks.findFirst.mockResolvedValueOnce({ ...recent, lastUserAgent: agent });
        await restApiKeyService.resolveUserByRawApiKey("raw", null);
        expect(mocks.update).not.toHaveBeenCalled();

        mocks.findFirst.mockResolvedValueOnce({ ...recent, lastUsedAt: null, lastUserAgent: agent });
        await restApiKeyService.resolveUserByRawApiKey("raw", "x".repeat(500));
        expect(mocks.update.mock.calls[0][0].data.lastUserAgent).toBe("x".repeat(200));
    });

    it("renews a CLI key to 90 days once fewer than 60 remain", async () => {
        const now = Date.now();
        mocks.findFirst.mockResolvedValueOnce({
            id: "k-2",
            source: "CLI",
            expiresAt: new Date(now + 30 * DAY),
            lastUsedAt: new Date(now),
        });
        await restApiKeyService.resolveUserByRawApiKey("raw");
        const { expiresAt } = mocks.update.mock.calls[0][0].data;
        expect(expiresAt.getTime()).toBeGreaterThanOrEqual(now + 90 * DAY);

        mocks.update.mockClear();
        mocks.findFirst.mockResolvedValueOnce({
            id: "k-2",
            source: "CLI",
            expiresAt: new Date(now + 80 * DAY),
            lastUsedAt: new Date(now),
        });
        await restApiKeyService.resolveUserByRawApiKey("raw");
        expect(mocks.update).not.toHaveBeenCalled();
    });

    it("looks keys up by hash, never by their value, and ignores unknown keys", async () => {
        mocks.findFirst.mockResolvedValueOnce(null);
        await expect(restApiKeyService.resolveUserByRawApiKey("raw-value")).resolves.toBeNull();
        expect(JSON.stringify(mocks.findFirst.mock.calls[0][0])).not.toContain("raw-value");
        expect(mocks.update).not.toHaveBeenCalled();
    });
});
