const mocks = vi.hoisted(() => ({
    bucket: vi.fn(),
    requireVerification: { value: true as boolean },
    sendVerificationEmail: vi.fn(),
    emailInUse: vi.fn(),
    pendingInvitations: vi.fn(),
    registerUser: vi.fn(),
    registerInvitedUser: vi.fn(),
    createOrganizationForUser: vi.fn(),
    assertPasswordNotCompromised: vi.fn(),
    assertConfigured: vi.fn(),
    sendSignUpAttempt: vi.fn(),
    emailDelivery: vi.fn(),
    findInvitation: vi.fn(),
    findUserGroup: vi.fn(),
}));
vi.mock("@/server/utils/rate-limit-bucket.utils", async (importOriginal) => ({
    ...(await importOriginal()),
    takeSharedBucket: mocks.bucket,
}));
vi.mock("@/server/auth/better-auth", () => ({
    auth: {
        options: {
            emailAndPassword: {
                get requireEmailVerification() {
                    return mocks.requireVerification.value;
                },
            },
        },
        api: { sendVerificationEmail: mocks.sendVerificationEmail },
    },
}));
vi.mock("@/server/auth/user.service", () => ({
    default: {
        emailInUse: mocks.emailInUse,
        pendingInvitations: mocks.pendingInvitations,
        registerUser: mocks.registerUser,
        registerInvitedUser: mocks.registerInvitedUser,
        createOrganizationForUser: mocks.createOrganizationForUser,
    },
}));
vi.mock("@/server/auth/password-policy.utils", () => ({
    assertPasswordNotCompromised: mocks.assertPasswordNotCompromised,
}));
vi.mock("@/server/platform/email.service", () => ({
    default: { assertConfigured: mocks.assertConfigured, sendSignUpAttempt: mocks.sendSignUpAttempt },
}));
vi.mock("@/server/config/platform-config", () => ({ isEmailDeliveryEnabled: mocks.emailDelivery }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: { invitation: { findFirst: mocks.findInvitation }, userGroup: { findUnique: mocks.findUserGroup } },
    },
}));

import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { ServiceException } from "@/shared/model/service.exception.model";
import { createPipeline } from "../pipeline";
import { resetLocalBuckets } from "../rate-limit";
import { authRoutes } from "./auth.routes";

const ORIGIN = "https://app.fastploy.test";
const person = {
    type: "session",
    session: { userId: "user-1", email: "ada@example.com", organizationId: "", organizationRole: "" },
} as RequesterIdentity;
const identify = vi.fn();
const handle = createPipeline({ surface: "app", routes: authRoutes, identify });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    handle(
        new Request(`${ORIGIN}/api/app${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
            body: JSON.stringify(body),
        }),
    );
const get = (path: string) => handle(new Request(`${ORIGIN}/api/app${path}`));

const account = {
    name: "Ada Lovelace",
    email: "Ada@Example.com",
    password: "long-test-password",
    confirmPassword: "long-test-password",
    callbackURL: "/accept-invitation?id=inv-1",
};

beforeEach(() => {
    vi.clearAllMocks();
    resetLocalBuckets();
    vi.stubEnv("PUBLIC_URL", ORIGIN);
    mocks.requireVerification.value = true;
    mocks.bucket.mockResolvedValue({ count: 1, resetAt: new Date(Date.now() + 60_000) });
    mocks.emailInUse.mockResolvedValue(false);
    mocks.pendingInvitations.mockResolvedValue([]);
    identify.mockResolvedValue({ identity: null, setCookie: [] });
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /auth/register", () => {
    it("creates the account with its name and sends the verification email, which goes on to the invitation", async () => {
        const response = await post("/auth/register", { ...account, organizationName: "Initech" });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ next: "verify" });
        expect(mocks.registerUser).toHaveBeenCalledWith("ada@example.com", "long-test-password", {
            name: "Ada Lovelace",
            organizationName: "Initech",
        });
        expect(mocks.sendVerificationEmail).toHaveBeenCalledWith({
            headers: expect.any(Headers),
            body: {
                email: "ada@example.com",
                callbackURL: "/accept-invitation?id=inv-1",
            },
        });
        expect(identify).not.toHaveBeenCalled();
    });

    it("gives an invited person who names no Organization none of their own", async () => {
        mocks.pendingInvitations.mockResolvedValue([{ id: "inv-1", organizationName: "Acme" }]);
        await post("/auth/register", { ...account, callbackURL: undefined });
        expect(mocks.registerInvitedUser).toHaveBeenCalledWith("ada@example.com", "long-test-password", {
            name: "Ada Lovelace",
        });
        expect(mocks.registerUser).not.toHaveBeenCalled();
        expect(mocks.sendVerificationEmail.mock.calls[0]?.[0].body.callbackURL).toBe("/");
    });

    it("lets the dashboard sign the new account in when no verification is required", async () => {
        mocks.requireVerification.value = false;
        const response = await post("/auth/register", account);
        expect(await response.json()).toEqual({ next: "signIn" });
        expect(mocks.assertConfigured).not.toHaveBeenCalled();
        expect(mocks.sendVerificationEmail).not.toHaveBeenCalled();
    });

    it("answers an address that has an account as it answers a new one, and emails its owner", async () => {
        mocks.emailInUse.mockResolvedValue(true);
        mocks.sendSignUpAttempt.mockRejectedValue(new Error("SMTP down"));
        const response = await post("/auth/register", account);
        expect(await response.json()).toEqual({ next: "verify" });
        expect(mocks.sendSignUpAttempt).toHaveBeenCalledWith("ada@example.com", `${ORIGIN}/auth`);
        expect(mocks.registerUser).not.toHaveBeenCalled();
    });

    it("says an address has an account when there is no verification email to hide behind", async () => {
        mocks.requireVerification.value = false;
        mocks.emailInUse.mockResolvedValue(true);
        const response = await post("/auth/register", account);
        expect(response.status).toBe(400);
        expect((await response.json()).detail).toBe("An account with this email already exists. Sign in instead.");
    });

    it("says so when the account exists but its verification email did not send", async () => {
        mocks.sendVerificationEmail.mockRejectedValue(new Error("SMTP down"));
        const response = await post("/auth/register", account);
        expect(response.status).toBe(400);
        expect((await response.json()).detail).toBe(
            "Account created, but the verification email didn't send. Sign in to get another.",
        );
    });

    it("refuses a breached password, mismatched passwords, and the sixth sign-up in a minute", async () => {
        mocks.assertPasswordNotCompromised.mockRejectedValueOnce(new ServiceException("Breached."));
        expect((await post("/auth/register", account)).status).toBe(400);
        const mismatch = await post("/auth/register", { ...account, confirmPassword: "something-else-entirely" });
        expect(mismatch.status).toBe(422);
        expect((await mismatch.json()).errors).toEqual({ confirmPassword: ["Passwords do not match."] });
        mocks.bucket.mockResolvedValue({ count: 6, resetAt: new Date(Date.now() + 30_000) });
        const limited = await post("/auth/register", account);
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toBeTruthy();
        expect(mocks.registerUser).not.toHaveBeenCalled();
    });
});

describe("POST /auth/password-screen", () => {
    it("passes a password no breach exposed, and refuses one that is", async () => {
        expect((await post("/auth/password-screen", { password: "a-fresh-password" })).status).toBe(200);
        expect(mocks.assertPasswordNotCompromised).toHaveBeenCalledWith("a-fresh-password");
        mocks.assertPasswordNotCompromised.mockRejectedValueOnce(new ServiceException("Breached."));
        const refused = await post("/auth/password-screen", { password: "password123456" });
        expect(refused.status).toBe(400);
        expect((await refused.json()).detail).toBe("Breached.");
    });

    it("allows ten screens a minute from one address", async () => {
        mocks.bucket.mockResolvedValue({ count: 11, resetAt: new Date(Date.now() + 30_000) });
        expect((await post("/auth/password-screen", { password: "a-fresh-password" })).status).toBe(429);
        expect(mocks.assertPasswordNotCompromised).not.toHaveBeenCalled();
    });
});

describe("GET /auth/sign-in-options", () => {
    it("offers password resets only when Fastploy can send email", async () => {
        mocks.emailDelivery.mockReturnValue(false);
        expect(await (await get("/auth/sign-in-options")).json()).toEqual({ passwordReset: false });
        mocks.emailDelivery.mockReturnValue(true);
        expect(await (await get("/auth/sign-in-options")).json()).toEqual({ passwordReset: true });
    });
});

/** A pending invitation as the database answers it. */
function invitation(overrides: Record<string, unknown> = {}) {
    return {
        email: "ada@example.com",
        expiresAt: new Date(Date.now() + 60_000),
        role: "member",
        userGroupId: null,
        inviter: { name: "Olivia Owner", email: "olivia@example.com" },
        organization: { name: "Acme", _count: { members: 4, projects: 3 } },
        ...overrides,
    };
}

describe("GET /invitation", () => {
    it("shows a pending invitation to whoever holds its link, and says when it expired", async () => {
        mocks.findInvitation.mockResolvedValue(invitation({ expiresAt: new Date(Date.now() + 60_000) }));
        const response = await get("/invitation?id=inv-1");
        expect(await response.json()).toEqual({
            email: "ada@example.com",
            organizationName: "Acme",
            invitedBy: "Olivia Owner",
            role: "Member",
            members: 4,
            projects: 3,
            expired: false,
        });
        expect(mocks.findInvitation).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "inv-1", status: "pending" } }),
        );
    });

    it("tells whoever holds an expired invitation's link only that it expired", async () => {
        mocks.findInvitation.mockResolvedValue(invitation({ expiresAt: new Date(0) }));
        expect(await (await get("/invitation?id=inv-1")).json()).toEqual({ expired: true });
        mocks.findInvitation.mockResolvedValue(invitation({ expiresAt: null }));
        expect(await (await get("/invitation?id=inv-1")).json()).toEqual({ expired: true });
    });

    it("names the role as Settings → Team does, and never the inviter's email", async () => {
        mocks.findInvitation.mockResolvedValue(
            invitation({ role: "admin", inviter: { name: "", email: "olivia@example.com" } }),
        );
        const body = await (await get("/invitation?id=inv-1")).json();
        expect(body).toMatchObject({ invitedBy: null, role: "Admin" });
        expect(JSON.stringify(body)).not.toContain("olivia@example.com");
        mocks.findInvitation.mockResolvedValue(invitation({ userGroupId: "group-1" }));
        mocks.findUserGroup.mockResolvedValue({ name: "Deployers" });
        expect((await (await get("/invitation?id=inv-1")).json()).role).toBe("Deployers");
        expect(mocks.findUserGroup).toHaveBeenCalledWith({ where: { id: "group-1" }, select: { name: true } });
        mocks.findUserGroup.mockResolvedValue(null);
        expect((await (await get("/invitation?id=inv-1")).json()).role).toBe("Member");
    });

    it("answers 404 for a revoked or used invitation, and 422 without an ID", async () => {
        mocks.findInvitation.mockResolvedValue(null);
        expect((await get("/invitation?id=inv-2")).status).toBe(404);
        expect((await get("/invitation")).status).toBe(422);
    });
});

describe("invitations and an Organization of one's own", () => {
    it("refuses someone signed out", async () => {
        expect((await get("/me/invitations")).status).toBe(401);
        expect((await post("/organizations", {})).status).toBe(401);
    });

    it("lists the pending invitations to the person's email", async () => {
        identify.mockResolvedValue({ identity: person, setCookie: [] });
        mocks.pendingInvitations.mockResolvedValue([{ id: "inv-1", organizationName: "Acme" }]);
        expect(await (await get("/me/invitations")).json()).toEqual([{ id: "inv-1", organizationName: "Acme" }]);
        expect(mocks.pendingInvitations).toHaveBeenCalledWith("ada@example.com");
    });

    it("creates the person's own Organization, and says why it could not", async () => {
        identify.mockResolvedValue({ identity: person, setCookie: [] });
        expect((await post("/organizations", { organizationName: "Initech" })).status).toBe(200);
        expect(mocks.createOrganizationForUser).toHaveBeenCalledWith("user-1", "ada@example.com", "Initech");
        mocks.createOrganizationForUser.mockRejectedValue(
            new ServiceException("You already belong to an Organization."),
        );
        const refused = await post("/organizations", {});
        expect(refused.status).toBe(400);
        expect((await post("/organizations", {}, { origin: "https://evil.test" })).status).toBe(403);
    });
});
