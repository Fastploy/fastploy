import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import userService from "@/server/auth/user.service";
import userGroupService from "@/server/auth/user-group.service";
import { ADMIN_ACCESS } from "@/shared/model/role-extended.model";

vi.mock("nodemailer", () => ({
    default: { createTransport: () => ({ sendMail: async () => ({}) }) },
}));

const base = "https://fastploy.example.com";
const password = "a-long-enough-password-1234";

describe("Invitations through Better Auth on PostgreSQL", () => {
    const ctx = createPrismaTestContext("invitation-group");
    let auth: typeof import("@/server/auth/better-auth").auth;
    let handleAuthRequest: typeof import("@/api/raw/auth").handleAuthRequest;
    let organizationInvitationService: typeof import("@/server/auth/organization-invitation.service").default;
    let nextIp = 1;

    // Better Auth binds the Prisma client on import, so it loads after the test database is in place.
    beforeAll(async () => {
        vi.stubEnv("PUBLIC_URL", base);
        vi.stubEnv("BETTER_AUTH_SECRET", "a-long-isolated-better-auth-testing-secret-123456");
        vi.stubEnv("FP_SMTP_URL", "smtp://smtp.example.com:587");
        vi.stubEnv("FP_EMAIL_FROM", "Fastploy <accounts@example.com>");
        // Have I Been Pwned knows none of these passwords.
        vi.stubGlobal("fetch", async () => new Response("0000000000000000000000000000000000A:0"));
        ({ auth } = await import("@/server/auth/better-auth"));
        ({ handleAuthRequest } = await import("@/api/raw/auth"));
        ({ default: organizationInvitationService } = await import("@/server/auth/organization-invitation.service"));
    });
    afterAll(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    async function call(path: string, body: unknown, cookie = "") {
        const headers = {
            "content-type": "application/json",
            origin: base,
            "x-real-ip": `198.51.100.${nextIp++}`,
            cookie,
        };
        return auth.handler(
            new Request(`${base}/api/auth/${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
        );
    }

    async function signedIn(email: string) {
        const { user, organization } = await userService.registerUser(email, password, { emailVerified: true });
        const response = await call("sign-in/email", { email, password });
        return { user, organization, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
    }

    it("puts the person who accepts into the group they were invited to", async () => {
        const owner = await signedIn("owner@example.com");
        const db = ctx.getDataAccess().client;
        const developers = await db.userGroup.create({
            data: { organizationId: owner.organization.id, name: "Developers" },
        });

        const invited = await call(
            "organization/invite-member",
            {
                email: "dev@example.com",
                role: "member",
                organizationId: owner.organization.id,
                userGroupId: developers.id,
            },
            owner.cookie,
        );
        expect(invited.status).toBe(200);
        const invitation = await db.invitation.findFirstOrThrow({ where: { email: "dev@example.com" } });
        expect(invitation.userGroupId).toBe(developers.id);

        const developer = await signedIn("dev@example.com");
        const accepted = await call(
            "organization/accept-invitation",
            { invitationId: invitation.id },
            developer.cookie,
        );
        expect(accepted.status).toBe(200);
        const member = await db.member.findFirstOrThrow({
            where: { organizationId: owner.organization.id, userId: developer.user.id },
        });
        expect(member.userGroupId).toBe(developers.id);
    });

    it("declines an invitation through the API's auth route, and the team no longer lists it", async () => {
        const owner = await signedIn("declined-owner@example.com");
        const db = ctx.getDataAccess().client;
        const organizationId = owner.organization.id;
        const group = await userGroupService.getMemberGroup(organizationId);
        await organizationInvitationService.invite(
            organizationId,
            "decliner@example.com",
            group.id,
            headersOf(owner.cookie),
        );
        const invitation = await db.invitation.findFirstOrThrow({ where: { email: "decliner@example.com" } });
        const lifetime = (invitation.expiresAt?.getTime() ?? 0) - Date.now();
        expect(lifetime).toBeGreaterThan(47 * 60 * 60_000);
        expect(lifetime).toBeLessThanOrEqual(48 * 60 * 60_000);
        const decliner = await signedIn("decliner@example.com");

        const headers = headersOf(decliner.cookie);
        headers.set("content-type", "application/json");
        const declined = await handleAuthRequest(
            new Request(`${base}/api/auth/organization/reject-invitation`, {
                method: "POST",
                headers,
                body: JSON.stringify({ invitationId: invitation.id }),
            }),
        );
        expect(declined.status).toBe(200);
        expect(await db.invitation.findUniqueOrThrow({ where: { id: invitation.id } })).toMatchObject({
            status: "rejected",
        });
        expect(await userService.pendingInvitations("decliner@example.com")).toEqual([]);
        expect(await db.member.count({ where: { organizationId, userId: decliner.user.id } })).toBe(0);
    });

    function headersOf(cookie: string) {
        return new Headers({ origin: base, cookie, "x-real-ip": `198.51.100.${nextIp++}` });
    }

    async function signIn(email: string) {
        const response = await call("sign-in/email", { email, password });
        return response.headers.get("set-cookie")?.split(";")[0] ?? "";
    }

    it("lets a person invited as Admin invite others, until their access becomes Member", async () => {
        const owner = await signedIn("admin-owner@example.com");
        const db = ctx.getDataAccess().client;
        const organizationId = owner.organization.id;
        await organizationInvitationService.invite(
            organizationId,
            "ops@example.com",
            ADMIN_ACCESS,
            headersOf(owner.cookie),
        );
        const invitation = await db.invitation.findFirstOrThrow({ where: { email: "ops@example.com" } });
        expect(invitation).toMatchObject({ role: "admin", userGroupId: null });
        const ops = await signedIn("ops@example.com");
        await call("organization/accept-invitation", { invitationId: invitation.id }, ops.cookie);
        const invite = (email: string) =>
            call("organization/invite-member", { email, role: "member", organizationId }, ops.cookie);

        expect((await invite("first@example.com")).status).toBe(200);
        const member = await db.member.findFirstOrThrow({ where: { organizationId, userId: ops.user.id } });
        expect(member).toMatchObject({ role: "admin", userGroupId: null });

        const memberGroup = await userGroupService.getMemberGroup(organizationId);
        await userGroupService.setMemberAccess(organizationId, ops.user.id, memberGroup.id);
        expect((await invite("second@example.com")).status).toBe(403);
    });

    it("signs an invited person up without an Organization of their own, and they join the inviting one", async () => {
        const owner = await signedIn("inviting-owner@example.com");
        const db = ctx.getDataAccess().client;
        const memberGroup = await userGroupService.getMemberGroup(owner.organization.id);
        await organizationInvitationService.invite(
            owner.organization.id,
            "Newcomer@example.com",
            memberGroup.id,
            headersOf(owner.cookie),
        );
        expect(await userService.pendingInvitations("Newcomer@Example.com")).toEqual([
            { id: expect.any(String), organizationName: owner.organization.name },
        ]);
        expect(await userService.pendingInvitations("stranger@example.com")).toEqual([]);
        const organizationsBefore = await db.organization.count();

        const { user } = await userService.registerInvitedUser("newcomer@example.com", password, {
            emailVerified: true,
        });

        expect(await db.organization.count()).toBe(organizationsBefore);
        expect(await db.member.count({ where: { userId: user.id } })).toBe(0);
        const invitation = await db.invitation.findFirstOrThrow({ where: { email: "newcomer@example.com" } });
        const accepted = await call(
            "organization/accept-invitation",
            { invitationId: invitation.id },
            await signIn("newcomer@example.com"),
        );
        expect(accepted.status).toBe(200);
        expect(await db.member.findFirstOrThrow({ where: { userId: user.id } })).toMatchObject({
            organizationId: owner.organization.id,
            role: "member",
            userGroupId: memberGroup.id,
        });
    });

    it("does not count an expired invitation as one to join", async () => {
        const owner = await signedIn("expired-owner@example.com");
        const db = ctx.getDataAccess().client;
        const memberGroup = await userGroupService.getMemberGroup(owner.organization.id);
        await organizationInvitationService.invite(
            owner.organization.id,
            "late@example.com",
            memberGroup.id,
            headersOf(owner.cookie),
        );
        await db.invitation.updateMany({ where: { email: "late@example.com" }, data: { expiresAt: new Date(0) } });

        expect(await userService.pendingInvitations("late@example.com")).toEqual([]);
    });

    it("lists expired invitations with their expiry, and resends them with the same access", async () => {
        const owner = await signedIn("resend-owner@example.com");
        const db = ctx.getDataAccess().client;
        const organizationId = owner.organization.id;
        const developers = await db.userGroup.create({ data: { organizationId, name: "Developers" } });
        const headers = headersOf(owner.cookie);
        await organizationInvitationService.invite(organizationId, "fresh@example.com", developers.id, headers);
        await organizationInvitationService.invite(organizationId, "stale@example.com", developers.id, headers);
        const stale = await db.invitation.findFirstOrThrow({ where: { email: "stale@example.com" } });
        await db.invitation.update({ where: { id: stale.id }, data: { expiresAt: new Date(0) } });

        const listed = await organizationInvitationService.listForTeam(organizationId);
        expect(listed.map(({ email, expired, access }) => ({ email, expired, access }))).toEqual(
            expect.arrayContaining([
                { email: "fresh@example.com", expired: false, access: "Developers" },
                { email: "stale@example.com", expired: true, access: "Developers" },
            ]),
        );
        expect(listed.find(({ email }) => email === "stale@example.com")?.expiresAt).toBe(new Date(0).toISOString());

        await organizationInvitationService.resend(organizationId, stale.id, headersOf(owner.cookie));

        expect(await db.invitation.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({
            status: "canceled",
        });
        const resent = await db.invitation.findFirstOrThrow({
            where: { email: "stale@example.com", status: "pending" },
        });
        expect(resent).toMatchObject({ role: "member", userGroupId: developers.id });
        expect(resent.id).not.toBe(stale.id);
        expect(resent.expiresAt?.getTime()).toBeGreaterThan(Date.now());

        const fresh = await db.invitation.findFirstOrThrow({ where: { email: "fresh@example.com" } });
        await organizationInvitationService.resend(organizationId, fresh.id, headersOf(owner.cookie));
        expect(await db.invitation.findUniqueOrThrow({ where: { id: fresh.id } })).toMatchObject({ status: "pending" });
    });

    it("puts someone invited to a group that is gone into the Member group, and resends such an invitation", async () => {
        const owner = await signedIn("fallback-owner@example.com");
        const db = ctx.getDataAccess().client;
        const organizationId = owner.organization.id;
        const temporary = await db.userGroup.create({ data: { organizationId, name: "Temporary" } });
        const headers = () => headersOf(owner.cookie);
        await organizationInvitationService.invite(organizationId, "orphan@example.com", temporary.id, headers());
        await organizationInvitationService.invite(organizationId, "resent@example.com", temporary.id, headers());
        await userGroupService.deleteById(organizationId, temporary.id);
        const memberGroup = await userGroupService.getMemberGroup(organizationId);

        const resent = await db.invitation.findFirstOrThrow({ where: { email: "resent@example.com" } });
        await organizationInvitationService.resend(organizationId, resent.id, headers());

        const orphanInvitation = await db.invitation.findFirstOrThrow({ where: { email: "orphan@example.com" } });
        const orphan = await signedIn("orphan@example.com");
        const accepted = await call(
            "organization/accept-invitation",
            { invitationId: orphanInvitation.id },
            orphan.cookie,
        );
        expect(accepted.status).toBe(200);
        expect(
            await db.member.findUniqueOrThrow({
                where: { organizationId_userId: { organizationId, userId: orphan.user.id } },
            }),
        ).toMatchObject({ role: "member", userGroupId: memberGroup.id });
    });

    it("refuses to resend another Organization's invitation", async () => {
        const owner = await signedIn("first-owner@example.com");
        const other = await signedIn("second-owner@example.com");
        const memberGroup = await userGroupService.getMemberGroup(other.organization.id);
        await organizationInvitationService.invite(
            other.organization.id,
            "theirs@example.com",
            memberGroup.id,
            headersOf(other.cookie),
        );
        const theirs = await ctx.getDataAccess().client.invitation.findFirstOrThrow({
            where: { email: "theirs@example.com" },
        });

        await expect(
            organizationInvitationService.resend(owner.organization.id, theirs.id, headersOf(owner.cookie)),
        ).rejects.toThrow("Invitation not found.");
    });
});
