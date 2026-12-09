import type { UserSession } from "@/shared/model/sim-session.model";

const mocks = vi.hoisted(() => ({
    getSession: vi.fn(),
    findMember: vi.fn(),
    updateSessions: vi.fn(),
    findSession: vi.fn(),
    getRole: vi.fn(),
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
        $context: Promise.resolve({ sessionConfig: { expiresIn: 7 * 86_400, updateAge: 86_400 } }),
    },
}));
vi.mock("./user-group.service", () => ({ default: { getRoleByUserMail: mocks.getRole } }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            member: { findFirst: mocks.findMember },
            session: { updateMany: mocks.updateSessions, findFirst: mocks.findSession },
        },
    },
}));

import userSessionService from "./user-session.service";

const DAY = 24 * 60 * 60;
const headers = new Headers({ cookie: "session=1" });
/** How the raw routes, streams and sockets ask: the database, without the refresh that would set the cookie cache's copy. */
const quietRead = { headers, returnHeaders: true, query: { disableCookieCache: true, disableRefresh: true } };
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
        mocks.findMember.mockResolvedValue({ organizationId: "organization-1", role: "member" });
        mocks.getRole.mockResolvedValue(null);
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
        expect(mocks.getSession).toHaveBeenCalledWith(quietRead);
        expect(mocks.getSession).toHaveBeenCalledOnce();
        expect(mocks.findMember).toHaveBeenCalledOnce();
        expect(mocks.getRole).toHaveBeenCalledWith("member@example.com", "organization-1");
    });

    it("finds no membership for a suspended person, so a suspension cuts off even a read of the cached session", async () => {
        await userSessionService.getFromHeaders(headers);
        expect(mocks.findMember).toHaveBeenCalledWith({
            where: expect.objectContaining({ userId: "user-1", user: { banned: false } }),
        });
    });

    it("looks up the membership and the role of the active Organization at once", async () => {
        let resolveMember: (member: unknown) => void = () => undefined;
        mocks.findMember.mockReturnValue(new Promise((resolve) => (resolveMember = resolve)));

        const pending = userSessionService.getFromHeaders(headers);
        await vi.waitFor(() => expect(mocks.getRole).toHaveBeenCalledOnce());
        resolveMember({ organizationId: "organization-1", role: "member" });

        await expect(pending).resolves.toMatchObject({ organizationId: "organization-1" });
    });

    it("includes the platform role and user group", async () => {
        const userGroup = { id: "group-1" };
        mocks.getRole.mockResolvedValue(userGroup);
        mocks.getSession.mockResolvedValue(authSession("organization-1", { role: "platform_owner" }));

        await expect(userSessionService.getFromHeaders(headers)).resolves.toMatchObject({
            platformRole: "platform_owner",
            userGroup,
        });
    });

    it("returns null without an authenticated session", async () => {
        mocks.getSession.mockResolvedValue(null);

        await expect(userSessionService.getFromHeaders(headers)).resolves.toBeNull();
        expect(mocks.findMember).not.toHaveBeenCalled();
    });

    it("switches to the oldest active membership when none is selected", async () => {
        mocks.getSession.mockResolvedValue(authSession(null));
        mocks.findMember.mockResolvedValue({ organizationId: "organization-2", role: "owner" });

        await expect(userSessionService.getFromHeaders(headers)).resolves.toMatchObject({
            organizationId: "organization-2",
            organizationRole: "owner",
        });
        expect(mocks.findMember).toHaveBeenCalledExactlyOnceWith({
            where: { userId: "user-1", organization: { platformStatus: "ACTIVE" }, user: { banned: false } },
            orderBy: { createdAt: "asc" },
        });
        expect(mocks.updateSessions).toHaveBeenCalledWith({
            where: { token: "token-1", activeOrganizationId: null },
            data: { activeOrganizationId: "organization-2" },
        });
        expect(mocks.getRole).toHaveBeenCalledExactlyOnceWith("member@example.com", "organization-2");
    });

    it("keeps an Organization chosen while it read, as right after sign-in, rather than the oldest membership", async () => {
        // The read saw no Organization (a cookie cache from sign-in); a switch to organization-3 landed meanwhile.
        mocks.getSession.mockResolvedValue(authSession(null));
        mocks.findMember
            .mockResolvedValueOnce({ organizationId: "organization-2", role: "owner" })
            .mockResolvedValueOnce({ organizationId: "organization-3", role: "admin" });
        mocks.updateSessions.mockResolvedValueOnce({ count: 0 });
        mocks.findSession.mockResolvedValueOnce({ activeOrganizationId: "organization-3" });

        await expect(userSessionService.getFromHeaders(headers)).resolves.toMatchObject({
            organizationId: "organization-3",
            organizationRole: "admin",
        });
        expect(mocks.findMember).toHaveBeenLastCalledWith({
            where: {
                organizationId: "organization-3",
                userId: "user-1",
                organization: { platformStatus: "ACTIVE" },
                user: { banned: false },
            },
        });

        // Still none, or one the person no longer belongs to: the oldest membership, for this request.
        for (const [current, switched] of [
            [{ activeOrganizationId: null }, undefined],
            [{ activeOrganizationId: "organization-4" }, null],
        ] as const) {
            mocks.findMember.mockReset().mockResolvedValueOnce({ organizationId: "organization-2", role: "owner" });
            if (switched === null) mocks.findMember.mockResolvedValueOnce(null);
            mocks.updateSessions.mockResolvedValueOnce({ count: 0 });
            mocks.findSession.mockResolvedValueOnce(current);
            await expect(userSessionService.getFromHeaders(headers)).resolves.toMatchObject({
                organizationId: "organization-2",
            });
        }
    });

    it("returns null when the user has no active membership", async () => {
        mocks.findMember.mockResolvedValue(null);

        await expect(userSessionService.getFromHeaders(headers)).resolves.toBeNull();
        expect(mocks.findMember).toHaveBeenCalledTimes(2);
        expect(mocks.updateSessions).not.toHaveBeenCalled();
    });

    it("neither extends the session nor falls back to another Organization on a recheck", async () => {
        mocks.findMember.mockResolvedValue(null);

        await expect(userSessionService.getFromHeaders(headers, { recheck: true })).resolves.toBeNull();
        expect(mocks.getSession).toHaveBeenCalledWith(quietRead);
        expect(mocks.findMember).toHaveBeenCalledOnce();
        expect(mocks.updateSessions).not.toHaveBeenCalled();
    });

    it("returns null for a suspended user without reading memberships", async () => {
        mocks.getSession.mockResolvedValue(authSession("organization-1", { banned: true }));

        await expect(userSessionService.getFromHeaders(headers)).resolves.toBeNull();
        expect(mocks.findMember).not.toHaveBeenCalled();
    });
});

describe("UserSessionService.readFromDatabase", () => {
    beforeEach(() => vi.clearAllMocks());
    const dueSession = () => {
        const due = authSession("organization-1");
        // Better Auth extends a session once less than its expiry minus its update age is left.
        due.session.expiresAt = new Date(Date.now() + 6 * DAY * 1000 - 1_000);
        return due;
    };

    it("reads once and refreshes nothing while the session is not due, so it sets no cookie", async () => {
        mocks.getSession.mockResolvedValue(authSession("organization-1"));
        await expect(userSessionService.readFromDatabase(headers)).resolves.toMatchObject({ setCookie: [] });
        expect(mocks.getSession).toHaveBeenCalledOnce();
        expect(mocks.getSession).toHaveBeenCalledWith(quietRead);
    });

    it("reads again to extend a session that is due, and never on a recheck", async () => {
        mocks.getSession.mockResolvedValue(dueSession());
        await userSessionService.readFromDatabase(headers);
        expect(mocks.getSession).toHaveBeenLastCalledWith({
            headers,
            returnHeaders: true,
            query: { disableCookieCache: true },
        });
        mocks.getSession.mockClear();
        await userSessionService.readFromDatabase(headers, { extend: false });
        expect(mocks.getSession).toHaveBeenCalledOnce();
    });

    it("does not read again without a session", async () => {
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
        expect(mocks.getSession).toHaveBeenCalledWith(quietRead);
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
        expect(mocks.findMember).not.toHaveBeenCalled();
    });

    it("reads the membership and group of another active Organization, or none", async () => {
        mocks.findMember.mockResolvedValue({ organizationId: "organization-2", role: "member" });
        mocks.getRole.mockResolvedValue(null);
        await expect(userSessionService.inOrganization(session, "organization-2")).resolves.toEqual({
            ...session,
            organizationId: "organization-2",
            organizationRole: "member",
            userGroup: undefined,
        });
        expect(mocks.findMember).toHaveBeenCalledWith({
            where: {
                organizationId: "organization-2",
                userId: "user-1",
                organization: { platformStatus: "ACTIVE" },
                user: { banned: false },
            },
        });
        expect(mocks.getRole).toHaveBeenCalledWith("member@example.com", "organization-2");
        mocks.findMember.mockResolvedValue(null);
        await expect(userSessionService.inOrganization(session, "organization-3")).resolves.toBeNull();
    });
});
