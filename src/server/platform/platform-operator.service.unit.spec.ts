const mocks = vi.hoisted(() => ({
    transaction: {
        $executeRaw: vi.fn(),
        user: { findUnique: vi.fn(), update: vi.fn(), count: vi.fn() },
        session: { deleteMany: vi.fn() },
        platformInvitation: { findUnique: vi.fn(), update: vi.fn() },
        platformAuditEvent: { create: vi.fn() },
        organization: { update: vi.fn() },
        member: { findUnique: vi.fn(), update: vi.fn() },
        userGroup: { findUnique: vi.fn() },
    },
    findOrganization: vi.fn(),
    record: vi.fn(),
    requestPasswordReset: vi.fn(),
    publish: vi.fn(),
    findComputes: vi.fn(),
    groupComputes: vi.fn(),
}));
vi.mock("@/server/auth/better-auth", () => ({
    auth: { api: { requestPasswordReset: mocks.requestPasswordReset } },
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            $transaction: async (operation: (transaction: unknown) => Promise<unknown>) => operation(mocks.transaction),
            organization: { findUnique: mocks.findOrganization },
            compute: { findMany: mocks.findComputes, groupBy: mocks.groupComputes },
            workerHeartbeat: { findFirst: vi.fn(async () => ({ beatAt: new Date() })) },
        },
    },
}));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));
vi.mock("./platform-audit.service", () => ({ default: { record: mocks.record } }));

import { createHash } from "node:crypto";
import { testConfirmation } from "@/__tests__/operator-confirmation.utils";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import platformOperatorService from "./platform-operator.service";

const { user, platformInvitation, member, session: sessions } = mocks.transaction;
const context = { ipAddress: "203.0.113.10", userAgent: "vitest" };
const confirmation = testConfirmation(context);
const operator: PlatformSession = {
    userId: "operator-1",
    email: "operator@example.com",
    name: "Operator",
    role: "platform_operator",
    twoFactorEnabled: true,
    sessionId: "session-1",
};
const actor = { role: "platform_owner", banned: false, deletedAt: null, twoFactorEnabled: true };

describe("PlatformOperatorService.setUserBan", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        user.count.mockResolvedValue(2);
    });

    const target = (overrides: Record<string, unknown> = {}) => ({
        id: "user-2",
        email: "user@example.com",
        role: "user",
        banned: false,
        deletedAt: null,
        ...overrides,
    });
    const arrange = (targetUser: unknown) =>
        user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
            where.id === operator.userId ? actor : targetUser,
        );

    it("suspends a user, revokes their sessions and records the reason", async () => {
        arrange(target());

        await platformOperatorService.setUserBan(operator, "user-2", true, "  Abuse report 42  ", confirmation);

        expect(user.update).toHaveBeenCalledWith({
            where: { id: "user-2" },
            data: { banned: true, banReason: "Abuse report 42", banExpires: null },
        });
        expect(sessions.deleteMany).toHaveBeenCalledWith({ where: { userId: "user-2" } });
        expect(mocks.record).toHaveBeenCalledWith(
            expect.objectContaining({
                action: "user.suspend",
                targetId: "user-2",
                reason: "Abuse report 42",
                metadata: { targetEmail: "user@example.com" },
                ...context,
            }),
            mocks.transaction,
        );
        // Spent in the change's own transaction once its rules passed, before it writes anything.
        expect(confirmation.spend).toHaveBeenCalledExactlyOnceWith(mocks.transaction);
        expect(confirmation.spend.mock.invocationCallOrder[0]).toBeLessThan(user.update.mock.invocationCallOrder[0]);
    });

    it("restores a platform owner once the current owner is confirmed", async () => {
        arrange(target({ role: "platform_owner", banned: true }));

        await platformOperatorService.setUserBan(operator, "user-2", false, "Appeal accepted", confirmation);

        expect(user.count).not.toHaveBeenCalled();
        expect(user.update).toHaveBeenCalledWith({
            where: { id: "user-2" },
            data: { banned: false, banReason: null, banExpires: null },
        });
        expect(mocks.record).toHaveBeenCalledWith(
            expect.objectContaining({ action: "user.restore" }),
            mocks.transaction,
        );
    });

    it("keeps the last active platform owner", async () => {
        arrange(target({ role: "platform_owner" }));
        user.count.mockResolvedValue(1);

        await expect(
            platformOperatorService.setUserBan(operator, "user-2", true, "Security review", confirmation),
        ).rejects.toThrow("Keep at least one active platform owner.");
        expect(user.update).not.toHaveBeenCalled();
        expect(confirmation.spend).not.toHaveBeenCalled();
    });

    it.each([
        ["the user does not exist", null, "Account not found."],
        ["the account was deleted", target({ deletedAt: new Date() }), "This account is deleted, so it can't change."],
    ])("refuses when %s", async (_, targetUser, message) => {
        arrange(targetUser);

        await expect(
            platformOperatorService.setUserBan(operator, "user-2", true, "Security review", confirmation),
        ).rejects.toThrow(message);
        expect(confirmation.spend).not.toHaveBeenCalled();
    });

    it("refuses to suspend the operator's own account without spending the confirmation", async () => {
        await expect(
            platformOperatorService.setUserBan(operator, operator.userId, true, "Security review", confirmation),
        ).rejects.toThrow("You can't suspend your own account.");
        expect(user.findUnique).not.toHaveBeenCalled();
        expect(confirmation.spend).not.toHaveBeenCalled();
    });
});

describe("PlatformOperatorService.acceptInvitation", () => {
    const identity = { userId: "user-2", email: " Invitee@Example.com ", sessionId: "session-current" };
    const invitation = (overrides: Record<string, unknown> = {}) => ({
        id: "invitation-1",
        email: "invitee@example.com",
        role: "platform_support",
        revokedAt: null,
        acceptedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        ...overrides,
    });
    const invitee = (overrides: Record<string, unknown> = {}) => ({
        id: "user-2",
        email: "INVITEE@example.com",
        banned: false,
        deletedAt: null,
        ...overrides,
    });

    beforeEach(() => {
        vi.clearAllMocks();
        platformInvitation.findUnique.mockResolvedValue(invitation());
        user.findUnique.mockResolvedValue(invitee());
    });

    it("grants the invited role, signs the user's other sessions out and audits the acceptance", async () => {
        await platformOperatorService.acceptInvitation(identity, "  token-1 ", context);

        expect(platformInvitation.findUnique).toHaveBeenCalledWith({
            where: { tokenHash: createHash("sha256").update("token-1").digest("hex") },
        });
        expect(platformInvitation.update).toHaveBeenCalledWith({
            where: { id: "invitation-1" },
            data: { acceptedAt: expect.any(Date), acceptedByUserId: "user-2" },
        });
        expect(user.update).toHaveBeenCalledWith({ where: { id: "user-2" }, data: { role: "platform_support" } });
        expect(sessions.deleteMany).toHaveBeenCalledWith({
            where: { userId: "user-2", id: { not: "session-current" } },
        });
        expect(mocks.transaction.platformAuditEvent.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                actorUserId: "user-2",
                actorRole: "platform_support",
                action: "platform.invitation.accept",
                targetId: "invitation-1",
                ipAddress: "203.0.113.10",
                userAgent: "vitest",
            }),
        });
    });

    it.each([
        ["missing", null],
        ["revoked", invitation({ revokedAt: new Date() })],
        ["already accepted", invitation({ acceptedAt: new Date() })],
        ["expired", invitation({ expiresAt: new Date(Date.now() - 1) })],
    ])("rejects an invitation that is %s", async (_, stored) => {
        platformInvitation.findUnique.mockResolvedValue(stored);

        await expect(platformOperatorService.acceptInvitation(identity, "token-1", context)).rejects.toThrow(
            "This invitation link no longer works. Ask for a new one.",
        );
        expect(user.update).not.toHaveBeenCalled();
    });

    it.each([
        ["missing", null],
        ["deleted", invitee({ deletedAt: new Date() })],
        ["suspended", invitee({ banned: true })],
    ])("rejects an account that is %s", async (_, account) => {
        user.findUnique.mockResolvedValue(account);

        await expect(platformOperatorService.acceptInvitation(identity, "token-1", context)).rejects.toThrow(
            "This account can't accept invitations.",
        );
    });

    it.each([
        ["the account email differs", () => user.findUnique.mockResolvedValue(invitee({ email: "other@example.com" }))],
        [
            "the invitation was sent elsewhere",
            () => platformInvitation.findUnique.mockResolvedValue(invitation({ email: "other@example.com" })),
        ],
    ])("requires the invited email when %s", async (_, arrange) => {
        arrange();

        await expect(platformOperatorService.acceptInvitation(identity, "token-1", context)).rejects.toThrow(
            "Sign in with the invited email address.",
        );
    });

    it("rejects an invitation with an unknown role", async () => {
        platformInvitation.findUnique.mockResolvedValue(invitation({ role: "user" }));

        await expect(platformOperatorService.acceptInvitation(identity, "token-1", context)).rejects.toThrow(
            "This invitation has a role that no longer exists. Ask for a new one.",
        );
    });
});

describe("PlatformOperatorService.setOrganizationStatus", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        user.findUnique.mockResolvedValue(actor);
        mocks.findOrganization.mockResolvedValue({ id: "organization-1" });
    });

    it("suspends an Organization and signs its members out", async () => {
        await platformOperatorService.setOrganizationStatus(
            operator,
            "organization-1",
            "SUSPENDED",
            "Unpaid invoices",
            confirmation,
        );

        expect(mocks.transaction.organization.update).toHaveBeenCalledWith({
            where: { id: "organization-1" },
            data: { platformStatus: "SUSPENDED", suspendedAt: expect.any(Date), suspendedReason: "Unpaid invoices" },
        });
        expect(sessions.deleteMany).toHaveBeenCalledWith({ where: { activeOrganizationId: "organization-1" } });
        expect(mocks.record).toHaveBeenCalledWith(
            expect.objectContaining({ action: "organization.suspend", organizationId: "organization-1" }),
            mocks.transaction,
        );
    });

    it("resumes an Organization without touching sessions", async () => {
        await platformOperatorService.setOrganizationStatus(
            operator,
            "organization-1",
            "ACTIVE",
            "Invoices paid",
            confirmation,
        );

        expect(mocks.transaction.organization.update).toHaveBeenCalledWith({
            where: { id: "organization-1" },
            data: { platformStatus: "ACTIVE", suspendedAt: null, suspendedReason: null },
        });
        expect(sessions.deleteMany).not.toHaveBeenCalled();
        expect(mocks.record).toHaveBeenCalledWith(
            expect.objectContaining({ action: "organization.resume" }),
            mocks.transaction,
        );
    });

    it("refuses unknown Organizations and operators whose access changed", async () => {
        mocks.findOrganization.mockResolvedValueOnce(null);
        await expect(
            platformOperatorService.setOrganizationStatus(operator, "missing", "ACTIVE", "Invoices paid", confirmation),
        ).rejects.toThrow("Organization not found.");

        user.findUnique.mockResolvedValue({ ...actor, twoFactorEnabled: false });
        await expect(
            platformOperatorService.setOrganizationStatus(
                operator,
                "organization-1",
                "ACTIVE",
                "Invoices paid",
                confirmation,
            ),
        ).rejects.toThrow("Your platform access changed. Sign in again.");
        expect(mocks.transaction.organization.update).not.toHaveBeenCalled();
    });
});

describe("PlatformOperatorService.setPlatformRole", () => {
    const owner: PlatformSession = { ...operator, userId: "owner-1", role: "platform_owner" };
    const arrange = (targetUser: unknown) =>
        user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
            where.id === owner.userId ? actor : targetUser,
        );

    beforeEach(() => {
        vi.clearAllMocks();
        user.count.mockResolvedValue(2);
    });

    it("demotes another platform owner while one remains", async () => {
        arrange({ id: "user-2", email: "owner2@example.com", role: "platform_owner", deletedAt: null });

        await platformOperatorService.setPlatformRole(
            owner,
            "user-2",
            "platform_support",
            "Role rotation",
            confirmation,
        );

        expect(user.count).toHaveBeenCalledOnce();
        expect(user.update).toHaveBeenCalledWith({ where: { id: "user-2" }, data: { role: "platform_support" } });
        expect(sessions.deleteMany).toHaveBeenCalledWith({ where: { userId: "user-2" } });
        expect(mocks.record).toHaveBeenCalledWith(
            expect.objectContaining({
                action: "platform.role.change",
                metadata: {
                    previousRole: "platform_owner",
                    newRole: "platform_support",
                    targetEmail: "owner2@example.com",
                },
            }),
            mocks.transaction,
        );
    });

    it("grants a role without checking remaining owners", async () => {
        arrange({ id: "user-2", email: "user@example.com", role: "user", deletedAt: null });

        await platformOperatorService.setPlatformRole(owner, "user-2", "platform_owner", "New owner", confirmation);

        expect(user.count).not.toHaveBeenCalled();
        expect(user.update).toHaveBeenCalledWith({ where: { id: "user-2" }, data: { role: "platform_owner" } });
    });

    it.each([
        ["the user does not exist", null, "Account not found."],
        [
            "the account was deleted",
            { id: "user-2", role: "user", deletedAt: new Date() },
            "This account is deleted, so it can't get platform access.",
        ],
    ])("refuses when %s", async (_, targetUser, message) => {
        arrange(targetUser);

        await expect(
            platformOperatorService.setPlatformRole(owner, "user-2", "platform_support", "Role rotation", confirmation),
        ).rejects.toThrow(message);
        expect(user.update).not.toHaveBeenCalled();
    });
});

describe("PlatformOperatorService.sendPasswordReset", () => {
    const arrange = (targetUser: unknown) =>
        user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
            where.id === operator.userId ? actor : targetUser,
        );

    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_SMTP_URL", "smtp://smtp.example.com:587");
    });
    afterEach(() => vi.unstubAllEnvs());

    it("audits the request, then emails the user a reset link without touching the password", async () => {
        arrange({ id: "user-2", email: "user@example.com", deletedAt: null });

        await platformOperatorService.sendPasswordReset(operator, "user-2", "  Customer lost access  ", confirmation);

        expect(mocks.record).toHaveBeenCalledWith(
            expect.objectContaining({
                action: "user.password_reset.send",
                targetId: "user-2",
                reason: "Customer lost access",
                metadata: { targetEmail: "user@example.com" },
                ...context,
            }),
            mocks.transaction,
        );
        expect(mocks.requestPasswordReset).toHaveBeenCalledWith({ body: { email: "user@example.com" } });
        expect(mocks.record.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.requestPasswordReset.mock.invocationCallOrder[0],
        );
        expect(user.update).not.toHaveBeenCalled();
        expect(sessions.deleteMany).not.toHaveBeenCalled();
    });

    it.each([
        ["an auditor", { ...operator, role: "platform_auditor" }, "user-2", "Your platform role can only view."],
        ["the operator's own account", operator, operator.userId, "Reset your own password from the sign-in page."],
    ])("refuses %s before reading the target", async (_, session, userId, message) => {
        await expect(
            platformOperatorService.sendPasswordReset(session as PlatformSession, userId, "Valid reason", confirmation),
        ).rejects.toThrow(message);
        expect(user.findUnique).not.toHaveBeenCalled();
    });

    it("refuses while email delivery is off", async () => {
        vi.stubEnv("FP_SMTP_URL", "");
        await expect(
            platformOperatorService.sendPasswordReset(operator, "user-2", "Valid reason", confirmation),
        ).rejects.toThrow("Email isn't set up on this Fastploy yet.");
        expect(mocks.requestPasswordReset).not.toHaveBeenCalled();
    });

    it("sends nothing for a deleted account", async () => {
        arrange({ id: "user-2", email: "deleted@example.com", deletedAt: new Date() });
        await expect(
            platformOperatorService.sendPasswordReset(operator, "user-2", "Valid reason", confirmation),
        ).rejects.toThrow("Account not found.");
        expect(mocks.record).not.toHaveBeenCalled();
        expect(mocks.requestPasswordReset).not.toHaveBeenCalled();
    });
});

describe("PlatformOperatorService Organization membership", () => {
    const membership = (userId: string, overrides: Record<string, unknown> = {}) => ({
        id: "member-1",
        userId,
        organizationId: "org-1",
        role: "member",
        userGroupId: null,
        ...overrides,
        user: { email: `${userId}@example.com`, deletedAt: null },
    });

    beforeEach(() => {
        vi.clearAllMocks();
        user.findUnique.mockResolvedValue(actor);
    });

    it("refuses to change or remove the acting operator's own membership", async () => {
        member.findUnique.mockResolvedValue(membership(operator.userId));
        const refusal = "Ask another platform operator to change your own Organization membership.";

        await expect(
            platformOperatorService.setOrganizationMemberRole(
                operator,
                "member-1",
                "owner",
                "Need access now",
                confirmation,
            ),
        ).rejects.toThrow(refusal);
        await expect(
            platformOperatorService.removeOrganizationMember(operator, "member-1", "Leaving this team", confirmation),
        ).rejects.toThrow(refusal);
        expect(member.update).not.toHaveBeenCalled();
        expect(mocks.record).not.toHaveBeenCalled();
    });

    it("changes another member's role and signs them out of the Organization", async () => {
        member.findUnique.mockResolvedValue(membership("user-2"));

        await platformOperatorService.setOrganizationMemberRole(
            operator,
            "member-1",
            "admin",
            "Owner request 7",
            confirmation,
        );

        expect(member.update).toHaveBeenCalledWith({
            where: { id: "member-1" },
            data: { role: "admin", userGroupId: null },
        });
        expect(sessions.deleteMany).toHaveBeenCalledWith({
            where: { userId: "user-2", activeOrganizationId: "org-1" },
        });
        expect(mocks.record).toHaveBeenCalledWith(
            expect.objectContaining({ action: "organization.member.role.change", targetId: "member-1" }),
            mocks.transaction,
        );
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "organization", id: "org-1", kind: "members" });
    });

    it("puts an admin made a member into the Member group, as the Team page does", async () => {
        member.findUnique.mockResolvedValue(membership("user-2", { role: "admin" }));
        mocks.transaction.userGroup.findUnique.mockResolvedValue({ id: "member-group" });

        await platformOperatorService.setOrganizationMemberRole(
            operator,
            "member-1",
            "member",
            "Owner request 8",
            confirmation,
        );

        expect(member.update).toHaveBeenCalledWith({
            where: { id: "member-1" },
            data: { role: "member", userGroupId: "member-group" },
        });
    });
});

describe("PlatformOperatorService.getComputeStatus", () => {
    it("counts Compute by their stored status, which follows their Servers' sessions and heartbeats", async () => {
        mocks.groupComputes.mockResolvedValue([
            { status: "READY", _count: { _all: 2 } },
            { status: "UNREACHABLE", _count: { _all: 1 } },
        ]);

        await expect(platformOperatorService.getComputeStatus()).resolves.toEqual([
            { status: "READY", count: 2 },
            { status: "UNREACHABLE", count: 1 },
        ]);
        expect(mocks.groupComputes).toHaveBeenCalledWith({ by: ["status"], _count: { _all: true } });
    });
});
