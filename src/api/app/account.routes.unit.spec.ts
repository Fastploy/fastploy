import { APIError } from "better-auth/api";

const mocks = vi.hoisted(() => ({
    changePassword: vi.fn(),
    changeEmail: vi.fn(),
    listKeys: vi.fn(),
    createKey: vi.fn(),
    deleteKey: vi.fn(),
    updateUser: vi.fn(),
    projects: vi.fn(),
    emailEnabled: vi.fn(),
    assertConfigured: vi.fn(),
    resolve: vi.fn(),
}));
vi.mock("@/server/auth/better-auth", () => ({
    auth: { api: { changePassword: mocks.changePassword, changeEmail: mocks.changeEmail } },
}));
vi.mock("@/server/auth/rest-api-key.service", () => ({
    default: { listByUserId: mocks.listKeys, create: mocks.createKey, deleteByIdForUser: mocks.deleteKey },
}));
vi.mock("@/server/auth/user.service", () => ({ default: { updateUser: mocks.updateUser } }));
vi.mock("@/server/projects/project.service", () => ({ default: { getReadable: mocks.projects } }));
vi.mock("@/server/config/platform-config", () => ({ isEmailDeliveryEnabled: mocks.emailEnabled }));
vi.mock("@/server/platform/email.service", () => ({ default: { assertConfigured: mocks.assertConfigured } }));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve, consumedParams: () => [] }));

import { accountRoutes } from "./account.routes";
import { appApi, MEMBER, OWNER } from "./app-api-test.utils";

const key = {
    id: "key-1",
    name: "CI",
    createdAt: new Date("2026-11-01T00:00:00Z"),
    expiresAt: null,
    role: "DEPLOY",
    projectIds: [],
    environmentIds: [],
    source: "SETTINGS",
    lastUsedAt: null,
    lastUserAgent: null,
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.emailEnabled.mockReturnValue(true);
    mocks.resolve.mockResolvedValue({ rows: { row: { id: "key-1" } }, subject: {} });
});

describe("Account and security on /api/app", () => {
    it("answers 401 to someone signed out", async () => {
        const call = appApi(accountRoutes, null);
        expect((await call("GET", "/account")).status).toBe(401);
        expect((await call("GET", "/account/api-keys")).status).toBe(401);
        expect(mocks.listKeys).not.toHaveBeenCalled();
    });

    it("says whether email changes are available, without reading keys", async () => {
        const { status, json } = await appApi(accountRoutes, MEMBER)("GET", "/account");
        expect(status).toBe(200);
        expect(json).toEqual({ emailAvailable: true });
        expect(mocks.listKeys).not.toHaveBeenCalled();
    });

    it("reads the person's keys and the Projects they may limit a key to", async () => {
        mocks.listKeys.mockResolvedValue([key]);
        mocks.projects.mockResolvedValue([{ id: "p-2", name: "Blog" }]);
        const { status, json } = await appApi(accountRoutes, MEMBER)("GET", "/account/api-keys");
        expect(status).toBe(200);
        expect(json).toEqual({
            apiKeys: [{ ...key, createdAt: "2026-11-01T00:00:00.000Z" }],
            projects: [{ id: "p-2", name: "Blog" }],
        });
        expect(mocks.listKeys).toHaveBeenCalledWith("user-2", "org-1");
        expect(mocks.projects).toHaveBeenCalledWith(MEMBER);
    });

    it("renames the person, and refuses an empty name with 422", async () => {
        const call = appApi(accountRoutes);
        expect((await call("POST", "/account/profile", { body: { name: " Ada " } })).status).toBe(200);
        expect(mocks.updateUser).toHaveBeenCalledWith("user-1", { name: "Ada" });
        const refused = await call("POST", "/account/profile", { body: { name: "" } });
        expect(refused.status).toBe(422);
        expect(mocks.updateUser).toHaveBeenCalledTimes(1);
    });

    it("changes the password and hands back the session Better Auth replaced", async () => {
        mocks.changePassword.mockResolvedValue({
            headers: new Headers([["set-cookie", "better-auth.session_token=new; Path=/"]]),
            response: {},
        });
        const body = { oldPassword: "old-password-1", newPassword: "new-password-12", confirmNewPassword: "" };
        const call = appApi(accountRoutes);

        const mismatch = await call("POST", "/account/password", {
            body: { ...body, confirmNewPassword: "other-password" },
        });
        expect(mismatch.json.detail).toBe("The passwords don't match.");
        const same = await call("POST", "/account/password", {
            body: {
                oldPassword: "same-password-1",
                newPassword: "same-password-1",
                confirmNewPassword: "same-password-1",
            },
        });
        expect(same.json.detail).toBe("Choose a different password from the current one.");

        const changed = await call("POST", "/account/password", {
            body: { ...body, confirmNewPassword: body.newPassword },
        });
        expect(changed.status).toBe(200);
        expect(changed.headers.get("set-cookie")).toContain("better-auth.session_token=new");
        expect(mocks.changePassword).toHaveBeenCalledWith(
            expect.objectContaining({
                body: { currentPassword: "old-password-1", newPassword: "new-password-12", revokeOtherSessions: true },
                returnHeaders: true,
            }),
        );
    });

    it.each([
        ["/account/password", 5, { oldPassword: "wrong", newPassword: "short", confirmNewPassword: "other" }],
        ["/account/email-change", 3, { newEmail: "limited@example.com" }],
    ])("limits %s to %i tries a minute for one person", async (path, allowed, body) => {
        const call = appApi(accountRoutes, { ...OWNER, userId: "limited", email: "limited@example.com" });
        const statuses: number[] = [];
        for (let attempt = 0; attempt <= allowed; attempt += 1)
            statuses.push((await call("POST", path, { body })).status);
        expect(statuses.slice(0, allowed)).not.toContain(429);
        expect(statuses[allowed]).toBe(429);
        const other = appApi(accountRoutes, { ...OWNER, userId: "another", email: "limited@example.com" });
        expect((await other("POST", path, { body })).status).not.toBe(429);
    });

    it("says what Better Auth refused, such as a wrong current password", async () => {
        mocks.changePassword.mockRejectedValue(new APIError("BAD_REQUEST", { message: "Invalid password" }));
        const { status, json } = await appApi(accountRoutes)("POST", "/account/password", {
            body: { oldPassword: "wrong", newPassword: "new-password-12", confirmNewPassword: "new-password-12" },
        });
        expect(status).toBe(400);
        expect(json.detail).toBe("Invalid password");
    });

    it("sends an email change to the current inbox, and refuses one without email delivery", async () => {
        const call = appApi(accountRoutes);
        const sent = await call("POST", "/account/email-change", { body: { newEmail: "New@Example.com" } });
        expect(sent.json).toEqual({
            message: "Approve the change from the email sent to owner@example.com, then verify new@example.com.",
        });
        expect(mocks.changeEmail).toHaveBeenCalledWith(
            expect.objectContaining({ body: { newEmail: "new@example.com", callbackURL: "/settings/account" } }),
        );
        expect((await call("POST", "/account/email-change", { body: { newEmail: OWNER.email } })).json.detail).toBe(
            "That's already your email.",
        );
        mocks.emailEnabled.mockReturnValue(false);
        expect((await call("POST", "/account/email-change", { body: { newEmail: "x@example.com" } })).status).toBe(400);
        expect(mocks.changeEmail).toHaveBeenCalledTimes(1);
    });

    it("creates a key, answering its only copy, and deletes one by its typed name", async () => {
        mocks.createKey.mockResolvedValue("raw-key");
        const call = appApi(accountRoutes);
        const created = await call("POST", "/account/api-keys", {
            body: { name: "CI", role: "READ", projectIds: ["p-1"], expiresAt: null },
        });
        expect(created.json).toEqual({ rawApiKey: "raw-key" });
        expect(mocks.createKey).toHaveBeenCalledWith("user-1", "org-1", {
            name: "CI",
            expiresAt: null,
            role: "READ",
            projectIds: ["p-1"],
        });

        const deleted = await call("DELETE", "/account/api-keys/key-1", { query: { confirmationName: "CI" } });
        expect(deleted.status).toBe(200);
        expect(mocks.deleteKey).toHaveBeenCalledWith("user-1", "org-1", "key-1", "CI");
        expect((await call("DELETE", "/account/api-keys/key-1")).status).toBe(422);
    });
});
