import type { UserSession } from "@/shared/model/sim-session.model";

const mocks = vi.hoisted(() => ({
    getSession: vi.fn(),
    membership: vi.fn(),
    updateSessions: vi.fn(),
    findSession: vi.fn(),
}));

// `getSession` answers what a read returns; with `returnHeaders`, Better Auth wraps it with the cookies it set.
vi.mock("./better-auth", () => ({
    auth: {
        api: {
            getSession: async (request: { returnHeaders?: boolean }) => {
                const response = await mocks.getSession(request);
                return request.returnHeaders ? { headers: new Headers(), response } : response;
            },
        },
    },
}));
vi.mock("./user-group.service", () => ({ default: { getMembership: mocks.membership } }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            session: { updateMany: mocks.updateSessions, findFirst: mocks.findSession },
        },
    },
}));

import userSessionService from "./user-session.service";

const DAY = 24 * 60 * 60;
const headers = new Headers({ cookie: "session=1" });
/** Every read asks the database; Better Auth extends the session itself once it is due. */
const read = { headers, returnHeaders: true };
/** An open connection's recheck never extends the session. */
const recheckRead = { ...read, query: { disableRefresh: true } };
const authSession = (
    activeOrganizationId: string | null,
    user: { role?: string | null; banned?: boolean; twoFactorEnabled?: boolean | null } = {},
) => ({
    user: {
        id: "user-1",
        email: "member@example.com",
        name: "Member",
        role: "user",
        banned: false,
        twoFactorEnabled: null,
        ...user,
    },
    // Signed in an hour ago: Better Auth would not extend it for another day.
    session: {
        id: "session-1",
        token: "token-1",
        activeOrganizationId,
        expiresAt: new Date(Date.now() + 7 * DAY * 1000 - 3_600_000),
    },
});

describe("UserSessionService.getFromHeaders", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getSession.mockResolvedValue(authSession("organization-1"));
        mocks.membership.mockResolvedValue({ organizationId: "organization-1", role: "member" });
        mocks.updateSessions.mockResolvedValue({ count: 1 });
    });

    it("returns the member session of the active Organization", async () => {
        await expect(userSessionService.getFromHeaders(headers)).resolves.toEqual({
            userId: "user-1",
            email: "member@example.com",
            organizationId: "organization-1",
            organizationRole: "member",
            platformRole: undefined,
            userGroup: undefined,
        });
        expect(mocks.getSession).toHaveBeenCalledWith(read);
        expect(mocks.getSession).toHaveBeenCalledOnce();
        expect(mocks.membership).toHaveBeenCalledOnce();
    });

    it("finds no membership for a suspended person, so a suspension cuts off the next read", async () => {
        await userSessionService.getFromHeaders(headers);
        expect(mocks.membership).toHaveBeenCalledWith(
            expect.objectContaining({ userId: "user-1", user: { banned: false } }),
        );
    });

    it("includes the platform role and user group", async () => {
        const userGroup = { id: "group-1" };
        mocks.membership.mockResolvedValue({ organizationId: "organization-1", role: "member", userGroup });
        mocks.getSession.mockResolvedValue(authSession("organization-1", { role: "platform_owner" }));

        await expect(userSessionService.getFromHeaders(headers)).resolves.toMatchObject({
            platformRole: "platform_owner",
            userGroup,
        });
    });

    it("returns null without an authenticated session", async () => {
        mocks.getSession.mockResolvedValue(null);

        await expect(userSessionService.getFromHeaders(headers)).resolves.toBeNull();
        expect(mocks.membership).not.toHaveBeenCalled();
    });

    it("switches to the oldest active membership when none is selected", async () => {
        mocks.getSession.mockResolvedValue(authSession(null));
        mocks.membership.mockResolvedValue({ organizationId: "organization-2", role: "owner" });

        await expect(userSessionService.getFromHeaders(headers)).resolves.toMatchObject({
            organizationId: "organization-2",
            organizationRole: "owner",
        });
        expect(mocks.membership).toHaveBeenCalledExactlyOnceWith(
            { userId: "user-1", organization: { platformStatus: "ACTIVE" }, user: { banned: false } },
            { createdAt: "asc" },
        );
        expect(mocks.updateSessions).toHaveBeenCalledWith({
            where: { token: "token-1", activeOrganizationId: null },
            data: { activeOrganizationId: "organization-2" },
        });
    });

    it("keeps an Organization chosen while it read, as right after sign-in, rather than the oldest membership", async () => {
        // The read saw no Organization, as right after sign-in; a switch to organization-3 landed meanwhile.
        mocks.getSession.mockResolvedValue(authSession(null));
        mocks.membership
            .mockResolvedValueOnce({ organizationId: "organization-2", role: "owner" })
            .mockResolvedValueOnce({ organizationId: "organization-3", role: "admin" });
        mocks.updateSessions.mockResolvedValueOnce({ count: 0 });
        mocks.findSession.mockResolvedValueOnce({ activeOrganizationId: "organization-3" });

        await expect(userSessionService.getFromHeaders(headers)).resolves.toMatchObject({
            organizationId: "organization-3",
            organizationRole: "admin",
        });
        expect(mocks.membership).toHaveBeenLastCalledWith({
            organizationId: "organization-3",
            userId: "user-1",
            organization: { platformStatus: "ACTIVE" },
            user: { banned: false },
        });

        // Still none, or one the person no longer belongs to: the oldest membership, for this request.
        for (const [current, switched] of [
            [{ activeOrganizationId: null }, undefined],
            [{ activeOrganizationId: "organization-4" }, null],
        ] as const) {
            mocks.membership.mockReset().mockResolvedValueOnce({ organizationId: "organization-2", role: "owner" });
            if (switched === null) mocks.membership.mockResolvedValueOnce(null);
            mocks.updateSessions.mockResolvedValueOnce({ count: 0 });
            mocks.findSession.mockResolvedValueOnce(current);
            await expect(userSessionService.getFromHeaders(headers)).resolves.toMatchObject({
                organizationId: "organization-2",
            });
        }
    });

    it("returns null when the user has no active membership", async () => {
        mocks.membership.mockResolvedValue(null);

        await expect(userSessionService.getFromHeaders(headers)).resolves.toBeNull();
        expect(mocks.membership).toHaveBeenCalledTimes(2);
        expect(mocks.updateSessions).not.toHaveBeenCalled();
    });

    it("neither extends the session nor falls back to another Organization on a recheck", async () => {
        mocks.membership.mockResolvedValue(null);

        await expect(userSessionService.getFromHeaders(headers, { recheck: true })).resolves.toBeNull();
        expect(mocks.getSession).toHaveBeenCalledWith(recheckRead);
        expect(mocks.membership).toHaveBeenCalledOnce();
        expect(mocks.updateSessions).not.toHaveBeenCalled();
    });

    it("returns null for a suspended user without reading memberships", async () => {
        mocks.getSession.mockResolvedValue(authSession("organization-1", { banned: true }));

        await expect(userSessionService.getFromHeaders(headers)).resolves.toBeNull();
        expect(mocks.membership).not.toHaveBeenCalled();
    });
});

describe("UserSessionService.readFromDatabase", () => {
    beforeEach(() => vi.clearAllMocks());

    it("reads the database once, letting Better Auth extend a due session, and never on a recheck", async () => {
        mocks.getSession.mockResolvedValue(authSession("organization-1"));
        await expect(userSessionService.readFromDatabase(headers)).resolves.toMatchObject({ setCookie: [] });
        expect(mocks.getSession).toHaveBeenCalledExactlyOnceWith(read);

        mocks.getSession.mockClear();
        await userSessionService.readFromDatabase(headers, { extend: false });
        expect(mocks.getSession).toHaveBeenCalledExactlyOnceWith(recheckRead);
    });

    it("answers no session without one", async () => {
        mocks.getSession.mockResolvedValue(null);
        await expect(userSessionService.readFromDatabase(headers)).resolves.toMatchObject({ session: null });
        expect(mocks.getSession).toHaveBeenCalledOnce();
    });
});

describe("UserSessionService.getIdentityFromHeaders", () => {
    beforeEach(() => vi.clearAllMocks());

    it("returns the signed-in identity from the session alone", async () => {
        mocks.getSession.mockResolvedValue(authSession("organization-1"));

        await expect(userSessionService.getIdentityFromHeaders(headers)).resolves.toEqual({
            userId: "user-1",
            email: "member@example.com",
            name: "Member",
            role: "user",
            twoFactorEnabled: false,
            sessionId: "session-1",
        });
        expect(mocks.getSession).toHaveBeenCalledWith(read);
    });

    it("reports two-factor sign-in and platform roles", async () => {
        mocks.getSession.mockResolvedValue(authSession(null, { role: "platform_operator", twoFactorEnabled: true }));

        await expect(userSessionService.getIdentityFromHeaders(headers)).resolves.toMatchObject({
            role: "platform_operator",
            twoFactorEnabled: true,
        });
    });

    it("treats a user without a role as a regular user", async () => {
        mocks.getSession.mockResolvedValue(authSession(null, { role: null }));
        await expect(userSessionService.getIdentityFromHeaders(headers)).resolves.toMatchObject({ role: "user" });
    });

    it("returns null without a session", async () => {
        mocks.getSession.mockResolvedValueOnce(null);
        await expect(userSessionService.getIdentityFromHeaders(headers)).resolves.toBeNull();
    });
});

describe("UserSessionService.inOrganization", () => {
    const session = {
        userId: "user-1",
        email: "member@example.com",
        organizationId: "organization-1",
        organizationRole: "owner",
        platformRole: undefined,
    } as UserSession;

    beforeEach(() => vi.clearAllMocks());

    it("keeps the session for its own Organization without asking again", async () => {
        await expect(userSessionService.inOrganization(session, "organization-1")).resolves.toBe(session);
        expect(mocks.membership).not.toHaveBeenCalled();
    });

    it("reads the membership and group of another active Organization, or none", async () => {
        mocks.membership.mockResolvedValue({ organizationId: "organization-2", role: "member" });
        await expect(userSessionService.inOrganization(session, "organization-2")).resolves.toEqual({
            ...session,
            organizationId: "organization-2",
            organizationRole: "member",
            userGroup: undefined,
        });
        expect(mocks.membership).toHaveBeenCalledWith({
            organizationId: "organization-2",
            userId: "user-1",
            organization: { platformStatus: "ACTIVE" },
            user: { banned: false },
        });
        mocks.membership.mockResolvedValue(null);
        await expect(userSessionService.inOrganization(session, "organization-3")).resolves.toBeNull();
    });
});
