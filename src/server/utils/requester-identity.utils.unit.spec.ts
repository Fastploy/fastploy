const mocks = vi.hoisted(() => ({ resolve: vi.fn(), group: vi.fn() }));
vi.mock("@/server/auth/rest-api-key.service", () => ({ default: { resolveUserByRawApiKey: mocks.resolve } }));
vi.mock("@/server/auth/user-group.service", () => ({ default: { getRoleByUserMail: mocks.group } }));

import { getIdentityFromApiKeyHeader } from "./requester-identity.utils";

describe("REST identity suspension", () => {
    const record = (banned = false, platformStatus = "ACTIVE", deletedAt: Date | null = null) => ({
        organizationId: "org-a",
        role: "DEPLOY",
        projectIds: ["p-1"],
        environmentIds: ["e-1"],
        user: {
            id: "user-a",
            email: "user@example.test",
            role: "user",
            banned,
            deletedAt,
            members: [{ organizationId: "org-a", role: "member", organization: { platformStatus } }],
        },
    });
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.group.mockResolvedValue({ name: "developer" });
    });
    it("carries the key's scope into the identity", async () => {
        mocks.resolve.mockResolvedValue(record());
        await expect(getIdentityFromApiKeyHeader("Bearer key")).resolves.toMatchObject({
            type: "apiKey",
            session: { userId: "user-a", organizationId: "org-a", organizationRole: "member" },
            scope: { role: "DEPLOY", projectIds: ["p-1"], environmentIds: ["e-1"] },
        });
    });
    it("marks requests from the fastploy CLI, so their Deployments say so", async () => {
        mocks.resolve.mockResolvedValue(record());
        expect((await getIdentityFromApiKeyHeader("Bearer key", "fastploy-cli/0.30.0 (codex)"))?.cli).toBe(true);
        expect((await getIdentityFromApiKeyHeader("Bearer key", "curl/8.0"))?.cli).toBeUndefined();
    });
    it("rejects a previously accepted key after a user ban", async () => {
        mocks.resolve.mockResolvedValue(record());
        expect(await getIdentityFromApiKeyHeader("Bearer key")).not.toBeNull();
        mocks.resolve.mockResolvedValue(record(true));
        expect(await getIdentityFromApiKeyHeader("Bearer key")).toBeNull();
    });
    it("rejects a previously accepted key after Organization suspension", async () => {
        mocks.resolve.mockResolvedValue(record());
        expect(await getIdentityFromApiKeyHeader("Bearer key")).not.toBeNull();
        mocks.resolve.mockResolvedValue(record(false, "SUSPENDED"));
        expect(await getIdentityFromApiKeyHeader("Bearer key")).toBeNull();
    });
    it("rejects deleted users before loading permissions", async () => {
        mocks.resolve.mockResolvedValue(record(false, "ACTIVE", new Date()));
        expect(await getIdentityFromApiKeyHeader("Bearer key")).toBeNull();
        expect(mocks.group).not.toHaveBeenCalled();
    });
    it("rejects keys whose Organization membership was removed", async () => {
        const key = record();
        key.user.members = [];
        mocks.resolve.mockResolvedValue(key);
        expect(await getIdentityFromApiKeyHeader("Bearer key")).toBeNull();
    });
});
