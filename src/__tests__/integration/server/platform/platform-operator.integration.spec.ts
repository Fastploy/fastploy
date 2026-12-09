import { testConfirmation } from "@/__tests__/operator-confirmation.utils";
import { issuedConfirmation } from "@/__tests__/operator-step-up-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import platformAuditService from "@/server/platform/platform-audit.service";
import platformBootstrapService from "@/server/platform/platform-bootstrap.service";
import platformOperatorService from "@/server/platform/platform-operator.service";
import type { AuthenticatedIdentity, PlatformSession } from "@/shared/model/platform-session.model";

describe("Platform operator security boundary", () => {
    const ctx = createPrismaTestContext("platform-operator");
    const bootstrapToken = "test-platform-bootstrap-token-that-is-long-enough";

    beforeEach(() => {
        process.env.FP_PLATFORM_BOOTSTRAP_TOKEN = bootstrapToken;
    });

    async function createIdentity(email: string): Promise<AuthenticatedIdentity> {
        const user = await ctx.getDataAccess().client.user.create({
            data: { id: crypto.randomUUID(), email, name: email, emailVerified: true },
        });
        const session = await ctx.getDataAccess().client.session.create({
            data: {
                id: crypto.randomUUID(),
                token: crypto.randomUUID(),
                userId: user.id,
                expiresAt: new Date(Date.now() + 60_000),
            },
        });
        return {
            userId: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            twoFactorEnabled: false,
            sessionId: session.id,
        };
    }

    async function createOwner(email = "owner@example.com"): Promise<PlatformSession> {
        const identity = await createIdentity(email);
        await ctx.getDataAccess().client.user.update({
            where: { id: identity.userId },
            data: { role: "platform_owner", twoFactorEnabled: true },
        });
        return { ...identity, role: "platform_owner", twoFactorEnabled: true };
    }

    it("claims exactly once and never stores the raw bootstrap token", async () => {
        const identity = await createIdentity("owner@example.com");
        await platformBootstrapService.claim(identity, bootstrapToken, { ipAddress: "127.0.0.1" });

        const user = await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: identity.userId } });
        const claim = await ctx.getDataAccess().client.platformBootstrapClaim.findUniqueOrThrow({
            where: { id: "platform-owner-bootstrap" },
        });
        expect(user.role).toBe("platform_owner");
        expect(claim.tokenFingerprint).not.toContain(bootstrapToken);
        expect(JSON.stringify(claim)).not.toContain(bootstrapToken);
        await expect(platformBootstrapService.claim(identity, bootstrapToken, {})).rejects.toThrow(
            "This Fastploy already has an owner.",
        );
    });

    it("allows only one winner under concurrent bootstrap claims", async () => {
        const [first, second] = await Promise.all([
            createIdentity("first@example.com"),
            createIdentity("second@example.com"),
        ]);
        const results = await Promise.allSettled([
            platformBootstrapService.claim(first, bootstrapToken, {}),
            platformBootstrapService.claim(second, bootstrapToken, {}),
        ]);
        expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
        expect(await ctx.getDataAccess().client.platformBootstrapClaim.count()).toBe(1);
        expect(await ctx.getDataAccess().client.user.count({ where: { role: "platform_owner" } })).toBe(1);
    });

    it("rejects wrong tokens and records no credential material", async () => {
        const identity = await createIdentity("owner@example.com");
        await expect(
            platformBootstrapService.claim(identity, "wrong-token-that-is-also-long-enough-123", {}),
        ).rejects.toThrow("That claim token didn't work. Check it and try again.");
        const event = await ctx.getDataAccess().client.platformAuditEvent.findFirstOrThrow();
        expect(event.outcome).toBe("DENIED");
        expect(JSON.stringify(event)).not.toContain("wrong-token");
    });

    it("redacts secrets recursively before audit storage", async () => {
        await platformAuditService.record({
            action: "security.test",
            targetType: "TEST",
            metadata: { token: "raw-token", nested: { password: "raw-password", safe: "visible" } },
        });
        const event = await ctx.getDataAccess().client.platformAuditEvent.findFirstOrThrow();
        expect(event.metadata).toEqual({ token: "[REDACTED]", nested: { password: "[REDACTED]", safe: "visible" } });
    });

    it("blocks every global read at the service boundary for non-platform users", async () => {
        const identity = await createIdentity("member@example.com");
        const session = { ...identity, role: "user" } as unknown as PlatformSession;

        await expect(platformOperatorService.getOverview(session)).rejects.toThrow("You don't have access to this.");
        expect(() => platformOperatorService.listOrganizations(session)).toThrow("You don't have access to this.");
        expect(() => platformOperatorService.listUsers(session)).toThrow("You don't have access to this.");
        expect(() => platformOperatorService.listComputes(session)).toThrow("You don't have access to this.");
        await expect(platformOperatorService.listOperations(session)).rejects.toThrow("You don't have access to this.");
        expect(() => platformOperatorService.listAuditEvents(session)).toThrow("You don't have access to this.");
        expect(() => platformOperatorService.listPlatformTeam(session)).toThrow("You don't have access to this.");
        expect(() => platformOperatorService.getUser(session, identity.userId)).toThrow(
            "You don't have access to this.",
        );
        expect(() => platformOperatorService.getOrganization(session, crypto.randomUUID())).toThrow(
            "You don't have access to this.",
        );
        await expect(platformOperatorService.getHealth(session)).rejects.toThrow("You don't have access to this.");
    });

    it("requires 2FA for mutations and revokes tenant sessions on suspension", async () => {
        const owner = await createIdentity("owner@example.com");
        const ownerSession: PlatformSession = { ...owner, role: "platform_owner" };
        const organization = await ctx.getDataAccess().client.organization.create({
            data: { id: crypto.randomUUID(), name: "Acme", slug: `acme-${crypto.randomUUID()}`, createdAt: new Date() },
        });
        await expect(
            platformOperatorService.setOrganizationStatus(
                ownerSession,
                organization.id,
                "SUSPENDED",
                "Security hold",
                testConfirmation(),
            ),
        ).rejects.toThrow("Turn on two-factor authentication to make changes here.");

        await ctx.getDataAccess().client.user.update({
            where: { id: owner.userId },
            data: { role: "platform_owner", twoFactorEnabled: true },
        });
        const member = await createIdentity("member@example.com");
        await ctx.getDataAccess().client.member.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                userId: member.userId,
                role: "member",
                createdAt: new Date(),
            },
        });
        await ctx.getDataAccess().client.session.updateMany({
            where: { userId: member.userId },
            data: { activeOrganizationId: organization.id },
        });
        await platformOperatorService.setOrganizationStatus(
            { ...ownerSession, twoFactorEnabled: true },
            organization.id,
            "SUSPENDED",
            "Security hold",
            testConfirmation(),
        );
        expect(
            (await ctx.getDataAccess().client.organization.findUniqueOrThrow({ where: { id: organization.id } }))
                .platformStatus,
        ).toBe("SUSPENDED");
        expect(await ctx.getDataAccess().client.session.count({ where: { userId: member.userId } })).toBe(0);
    });

    it("protects the last active owner and revokes sessions after role changes", async () => {
        const owner = await createIdentity("owner@example.com");
        const target = await createIdentity("target@example.com");
        await ctx.getDataAccess().client.user.update({
            where: { id: owner.userId },
            data: { role: "platform_owner", twoFactorEnabled: true },
        });
        await ctx
            .getDataAccess()
            .client.user.update({ where: { id: target.userId }, data: { role: "platform_support" } });
        const session: PlatformSession = { ...owner, role: "platform_owner", twoFactorEnabled: true };
        await platformOperatorService.setPlatformRole(
            session,
            target.userId,
            "platform_auditor",
            "Quarterly access review",
            testConfirmation(),
        );
        expect(await ctx.getDataAccess().client.session.count({ where: { userId: target.userId } })).toBe(0);
        await expect(
            platformOperatorService.setPlatformRole(
                session,
                owner.userId,
                "user",
                "Remove owner access",
                testConfirmation(),
            ),
        ).rejects.toThrow("Ask another owner to change your platform role.");
    });

    it("keeps one active platform owner under concurrent cross-demotions", async () => {
        const first = await createOwner("first-owner@example.com");
        const second = await createOwner("second-owner@example.com");

        const results = await Promise.allSettled([
            platformOperatorService.setPlatformRole(
                first,
                second.userId,
                "user",
                "Concurrent security change",
                testConfirmation(),
            ),
            platformOperatorService.setPlatformRole(
                second,
                first.userId,
                "user",
                "Concurrent security change",
                testConfirmation(),
            ),
        ]);

        expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
        expect(
            await ctx.getDataAccess().client.user.count({
                where: { role: "platform_owner", banned: false, deletedAt: null },
            }),
        ).toBe(1);
    });

    it("revokes all target sessions with an atomic audit event", async () => {
        const owner = await createOwner();
        const target = await createIdentity("target@example.com");
        await ctx.getDataAccess().client.session.create({
            data: {
                id: crypto.randomUUID(),
                token: crypto.randomUUID(),
                userId: target.userId,
                expiresAt: new Date(Date.now() + 60_000),
            },
        });

        const count = await platformOperatorService.revokeUserSessions(
            owner,
            target.userId,
            "Suspected credential exposure",
            testConfirmation({ ipAddress: "127.0.0.1" }),
        );

        expect(count).toBe(2);
        expect(await ctx.getDataAccess().client.session.count({ where: { userId: target.userId } })).toBe(0);
        const audit = await ctx.getDataAccess().client.platformAuditEvent.findFirstOrThrow({
            where: { action: "user.sessions.revoke" },
        });
        expect(audit.reason).toBe("Suspected credential exposure");
        expect(audit.metadata).toMatchObject({ revokedSessions: 2 });
    });

    it("spends the operator's confirmation only with a change its rules allow", async () => {
        const owner = await createOwner();
        const target = await createIdentity("target@example.com");
        const confirmation = await issuedConfirmation(owner, { action: "setUserBan", target: target.userId });

        await expect(
            platformOperatorService.setUserBan(owner, owner.userId, true, "Security review", confirmation),
        ).rejects.toThrow("You can't suspend your own account.");
        await expect(
            platformOperatorService.revokePlatformInvitation(
                owner,
                crypto.randomUUID(),
                "No longer needed",
                confirmation,
            ),
        ).rejects.toThrow("Invitation not found.");
        expect(await confirmation.isActive()).toBe(true);

        await platformOperatorService.setUserBan(owner, target.userId, true, "Security review", confirmation);
        expect(await confirmation.isActive()).toBe(false);

        // A spent confirmation refuses the next change and rolls it back.
        await expect(
            platformOperatorService.setUserBan(owner, target.userId, false, "Appeal accepted", confirmation),
        ).rejects.toThrow("Your verification expired. Verify again.");
        const user = await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: target.userId } });
        expect(user.banned).toBe(true);
        expect(
            await ctx.getDataAccess().client.platformAuditEvent.count({
                where: { action: "operator.step_up.consume", outcome: "DENIED" },
            }),
        ).toBe(1);
    });

    it("spends a confirmation only on the change and target it was issued for", async () => {
        const owner = await createOwner();
        const target = await createIdentity("target@example.com");
        // Left unspent by a refused "Revoke invitation", then tried on "Delete account".
        const issuedFor = { action: "revokePlatformInvitation", target: crypto.randomUUID() } as const;
        const elsewhere = await issuedConfirmation(owner, issuedFor, {
            action: "deleteUserAccount",
            target: target.userId,
        });

        await expect(
            platformOperatorService.deleteUserAccount(
                owner,
                target.userId,
                target.email,
                "Customer asked to leave",
                elsewhere,
            ),
        ).rejects.toThrow("Your verification expired. Verify again.");
        const user = await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: target.userId } });
        expect(user.deletedAt).toBeNull();
        expect(await elsewhere.isActive()).toBe(true);
    });

    it("suspends the Organization the operator's own session is active in", async () => {
        const owner = await createOwner();
        const organization = await ctx.getDataAccess().client.organization.create({
            data: { id: crypto.randomUUID(), name: "Acme", slug: `acme-${crypto.randomUUID()}`, createdAt: new Date() },
        });
        await ctx.getDataAccess().client.session.update({
            where: { id: owner.sessionId },
            data: { activeOrganizationId: organization.id },
        });
        const confirmation = await issuedConfirmation(owner, {
            action: "setOrganizationStatus",
            target: organization.id,
        });

        await platformOperatorService.setOrganizationStatus(
            owner,
            organization.id,
            "SUSPENDED",
            "Security hold",
            confirmation,
        );

        const suspended = await ctx.getDataAccess().client.organization.findUniqueOrThrow({
            where: { id: organization.id },
        });
        expect(suspended.platformStatus).toBe("SUSPENDED");
        expect(
            await ctx.getDataAccess().client.platformAuditEvent.count({ where: { action: "organization.suspend" } }),
        ).toBe(1);
    });

    it("supports owner-controlled verification and two-factor recovery", async () => {
        const owner = await createOwner();
        const target = await createIdentity("recovery@example.com");
        await ctx.getDataAccess().client.user.update({
            where: { id: target.userId },
            data: { emailVerified: false, twoFactorEnabled: true },
        });
        await ctx.getDataAccess().client.twoFactor.create({
            data: {
                id: crypto.randomUUID(),
                userId: target.userId,
                secret: crypto.randomUUID(),
                backupCodes: "encrypted-backup-codes",
            },
        });
        // A reset link in flight, stored under a hashed identifier with the user ID as its value.
        await ctx.getDataAccess().client.verification.create({
            data: { id: "reset", identifier: "hashed", value: target.userId, expiresAt: new Date(Date.now() + 60_000) },
        });

        await platformOperatorService.setUserEmailVerified(
            owner,
            target.userId,
            true,
            "Ownership verified by support",
            testConfirmation(),
        );
        expect(
            (await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: target.userId } })).emailVerified,
        ).toBe(true);
        expect(await ctx.getDataAccess().client.verification.count({ where: { value: target.userId } })).toBe(0);

        await ctx.getDataAccess().client.session.create({
            data: {
                id: crypto.randomUUID(),
                token: crypto.randomUUID(),
                userId: target.userId,
                expiresAt: new Date(Date.now() + 60_000),
            },
        });
        await platformOperatorService.resetUserTwoFactor(
            owner,
            target.userId,
            "User lost authenticator device",
            testConfirmation(),
        );
        const user = await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: target.userId } });
        expect(user.twoFactorEnabled).toBe(false);
        expect(await ctx.getDataAccess().client.twoFactor.count({ where: { userId: target.userId } })).toBe(0);
        expect(await ctx.getDataAccess().client.session.count({ where: { userId: target.userId } })).toBe(0);
    });

    it("keeps identity recovery and account deletion owner-only", async () => {
        const managerIdentity = await createIdentity("manager@example.com");
        await ctx.getDataAccess().client.user.update({
            where: { id: managerIdentity.userId },
            data: { role: "platform_operator", twoFactorEnabled: true },
        });
        const manager: PlatformSession = {
            ...managerIdentity,
            role: "platform_operator",
            twoFactorEnabled: true,
        };
        const target = await createIdentity("target@example.com");

        await expect(
            platformOperatorService.setUserEmailVerified(
                manager,
                target.userId,
                true,
                "Support verified ownership",
                testConfirmation(),
            ),
        ).rejects.toThrow("Only platform owners can do this.");
        await expect(
            platformOperatorService.deleteUserAccount(
                manager,
                target.userId,
                target.email,
                "User requested erasure",
                testConfirmation(),
            ),
        ).rejects.toThrow("Only platform owners can do this.");
    });

    it("protects the last tenant owner and revokes tenant-scoped access on membership removal", async () => {
        const owner = await createOwner();
        const tenantOwner = await createIdentity("tenant-owner@example.com");
        const tenantMember = await createIdentity("tenant-member@example.com");
        const organization = await ctx.getDataAccess().client.organization.create({
            data: { id: crypto.randomUUID(), name: "Acme", slug: `acme-${crypto.randomUUID()}`, createdAt: new Date() },
        });
        const ownerMember = await ctx.getDataAccess().client.member.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                userId: tenantOwner.userId,
                role: "owner",
                createdAt: new Date(),
            },
        });
        const regularMember = await ctx.getDataAccess().client.member.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                userId: tenantMember.userId,
                role: "member",
                createdAt: new Date(),
            },
        });
        await ctx.getDataAccess().client.session.updateMany({
            where: { userId: tenantMember.userId },
            data: { activeOrganizationId: organization.id },
        });
        await ctx.getDataAccess().client.restApiKey.create({
            data: {
                userId: tenantMember.userId,
                organizationId: organization.id,
                name: "automation",
                keyHash: crypto.randomUUID(),
            },
        });

        await expect(
            platformOperatorService.setOrganizationMemberRole(
                owner,
                ownerMember.id,
                "admin",
                "Support access correction",
                testConfirmation(),
            ),
        ).rejects.toThrow("Keep at least one Organization owner.");
        await expect(
            platformOperatorService.removeOrganizationMember(
                owner,
                ownerMember.id,
                "Requested tenant cleanup",
                testConfirmation(),
            ),
        ).rejects.toThrow("Keep at least one Organization owner: add another owner first.");

        await platformOperatorService.removeOrganizationMember(
            owner,
            regularMember.id,
            "Requested tenant cleanup",
            testConfirmation(),
        );
        expect(await ctx.getDataAccess().client.member.count({ where: { id: regularMember.id } })).toBe(0);
        expect(
            await ctx
                .getDataAccess()
                .client.restApiKey.count({ where: { userId: tenantMember.userId, organizationId: organization.id } }),
        ).toBe(0);
        expect(await ctx.getDataAccess().client.session.count({ where: { userId: tenantMember.userId } })).toBe(0);
    });

    it("permanently erases account access while retaining an audit-safe tombstone", async () => {
        const owner = await createOwner();
        const target = await createIdentity("delete-me@example.com");
        const organization = await ctx.getDataAccess().client.organization.create({
            data: { id: crypto.randomUUID(), name: "Acme", slug: `acme-${crypto.randomUUID()}`, createdAt: new Date() },
        });
        await ctx.getDataAccess().client.account.create({
            data: {
                id: crypto.randomUUID(),
                accountId: target.email,
                providerId: "credential",
                userId: target.userId,
                password: "sensitive-password-hash",
            },
        });
        await ctx.getDataAccess().client.member.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                userId: target.userId,
                role: "member",
                createdAt: new Date(),
            },
        });
        await ctx.getDataAccess().client.platformInvitation.create({
            data: {
                email: target.email,
                role: "platform_support",
                tokenHash: crypto.randomUUID(),
                invitedByUserId: owner.userId,
                expiresAt: new Date(Date.now() + 60_000),
            },
        });
        await ctx.getDataAccess().client.platformAuditEvent.create({
            data: {
                actorUserId: target.userId,
                actorEmail: target.email,
                action: "user.test",
                targetType: "USER",
                targetId: target.userId,
                metadata: { targetEmail: target.email },
            },
        });

        await expect(
            platformOperatorService.deleteUserAccount(
                owner,
                target.userId,
                "wrong@example.com",
                "User requested erasure",
                testConfirmation(),
            ),
        ).rejects.toThrow("Type the account's email address to confirm.");
        await platformOperatorService.deleteUserAccount(
            owner,
            target.userId,
            target.email,
            "User requested erasure",
            testConfirmation(),
        );

        const tombstone = await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: target.userId } });
        expect(tombstone.deletedAt).toBeInstanceOf(Date);
        expect(tombstone.email).toBe(`deleted+${target.userId}@deleted.fastploy.invalid`);
        expect(tombstone.name).toBe("Deleted user");
        expect(tombstone.role).toBe("user");
        expect(tombstone.banned).toBe(true);
        expect(await ctx.getDataAccess().client.account.count({ where: { userId: target.userId } })).toBe(0);
        expect(await ctx.getDataAccess().client.session.count({ where: { userId: target.userId } })).toBe(0);
        expect(await ctx.getDataAccess().client.member.count({ where: { userId: target.userId } })).toBe(0);
        expect(
            await ctx.getDataAccess().client.platformInvitation.count({
                where: { email: tombstone.email, revokedAt: { not: null } },
            }),
        ).toBe(1);
        const priorAudit = await ctx.getDataAccess().client.platformAuditEvent.findFirstOrThrow({
            where: { action: "user.test" },
        });
        expect(priorAudit.actorEmail).toBeNull();
        expect(priorAudit.metadata).toEqual({});
        expect(await ctx.getDataAccess().client.platformAuditEvent.count({ where: { action: "user.delete" } })).toBe(1);
    });

    it("rejects deletion when the account is an Organization's sole owner", async () => {
        const platformOwner = await createOwner();
        const target = await createIdentity("sole-tenant-owner@example.com");
        const organization = await ctx.getDataAccess().client.organization.create({
            data: { id: crypto.randomUUID(), name: "Solo", slug: `solo-${crypto.randomUUID()}`, createdAt: new Date() },
        });
        await ctx.getDataAccess().client.member.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                userId: target.userId,
                role: "owner",
                createdAt: new Date(),
            },
        });

        await expect(
            platformOperatorService.deleteUserAccount(
                platformOwner,
                target.userId,
                target.email,
                "User requested erasure",
                testConfirmation(),
            ),
        ).rejects.toThrow("Keep at least one Organization owner.");
        expect(await ctx.getDataAccess().client.member.count({ where: { userId: target.userId } })).toBe(1);
    });

    it("revokes pending platform invitations but not accepted invitations", async () => {
        const owner = await createOwner();
        const invitation = await ctx.getDataAccess().client.platformInvitation.create({
            data: {
                email: "support@example.com",
                role: "platform_support",
                tokenHash: crypto.randomUUID(),
                invitedByUserId: owner.userId,
                expiresAt: new Date(Date.now() + 60_000),
            },
        });
        await platformOperatorService.revokePlatformInvitation(
            owner,
            invitation.id,
            "Invitation no longer needed",
            testConfirmation(),
        );
        expect(
            (await ctx.getDataAccess().client.platformInvitation.findUniqueOrThrow({ where: { id: invitation.id } }))
                .revokedAt,
        ).toBeInstanceOf(Date);
        await expect(
            platformOperatorService.revokePlatformInvitation(
                owner,
                invitation.id,
                "Invitation no longer needed",
                testConfirmation(),
            ),
        ).rejects.toThrow("This invitation was already revoked.");
    });

    it("never returns credential or invitation hash material from operator reads", async () => {
        const owner = await createOwner();
        const target = await createIdentity("safe-read@example.com");
        await ctx.getDataAccess().client.account.create({
            data: {
                id: crypto.randomUUID(),
                accountId: target.email,
                providerId: "credential",
                userId: target.userId,
                password: "password-hash-must-stay-server-side",
                accessToken: "access-token-must-stay-server-side",
            },
        });
        await ctx.getDataAccess().client.platformInvitation.create({
            data: {
                email: "invitee@example.com",
                role: "platform_support",
                tokenHash: "invitation-hash-must-stay-server-side",
                invitedByUserId: owner.userId,
                expiresAt: new Date(Date.now() + 60_000),
            },
        });

        const user = await platformOperatorService.getUser(owner, target.userId);
        const team = await platformOperatorService.listPlatformTeam(owner);
        const serialized = JSON.stringify({ user, team });
        expect(serialized).not.toContain("password-hash-must-stay-server-side");
        expect(serialized).not.toContain("access-token-must-stay-server-side");
        expect(serialized).not.toContain("invitation-hash-must-stay-server-side");
    });

    it("pages Operations without skipping or repeating any that share a millisecond", async () => {
        const client = ctx.getDataAccess().client;
        const owner = await createOwner();
        const { organization, compute } = await createTestOrganizationAndCompute("operations");
        const { project, environment } = await createTestProjectAndEnvironment(
            "operations",
            organization.id,
            compute.id,
        );
        const app = await client.app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        const instant = new Date("2026-03-01T12:00:00.123Z");
        await client.appDeployment.createMany({
            data: Array.from({ length: 120 }, () => ({
                id: crypto.randomUUID(),
                appId: app.id,
                trigger: "push",
                forceBuild: false,
                createdAt: instant,
            })),
        });
        await client.appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                trigger: "push",
                forceBuild: false,
                createdAt: new Date(0),
            },
        });

        const seen: string[] = [];
        const sizes: number[] = [];
        let cursor: Awaited<ReturnType<typeof platformOperatorService.listOperations>>["nextCursor"];
        do {
            // react-doctor-disable-next-line react-doctor/async-await-in-loop -- each page starts at the cursor the previous page returned
            const { page, nextCursor } = await platformOperatorService.listOperations(owner, cursor);
            sizes.push(page.appDeployments.length);
            seen.push(...page.appDeployments.map(({ id }) => id));
            cursor = nextCursor;
        } while (cursor);

        expect(sizes).toEqual([50, 50, 21]);
        expect(new Set(seen).size).toBe(121);
    });

    it("shows each console change once in recent activity", async () => {
        const owner = await createOwner();
        const actor = { userId: owner.userId, email: owner.email, role: owner.role };
        const record = (action: string, outcome?: "SUCCESS" | "DENIED") =>
            platformAuditService.record({ actor, action, targetType: "TEST", outcome });
        await record("operator.step_up");
        await record("platform.settings.cleanup.requested");
        await record("platform.settings.cleanup");
        await record("operator.step_up", "DENIED");

        const { recentAudit } = await platformOperatorService.getOverview(owner);

        expect(recentAudit.map(({ action, outcome }) => `${action}:${outcome}`).sort()).toEqual([
            "operator.step_up:DENIED",
            "platform.settings.cleanup:SUCCESS",
        ]);
    });

    it("counts only active sessions and leaves deleted accounts out of every user count", async () => {
        const client = ctx.getDataAccess().client;
        const owner = await createOwner();
        const member = await createIdentity("member@example.com");
        await client.session.create({
            data: {
                id: crypto.randomUUID(),
                token: crypto.randomUUID(),
                userId: member.userId,
                expiresAt: new Date(Date.now() - 60_000),
            },
        });
        await client.user.create({
            data: { id: crypto.randomUUID(), email: "gone@example.com", name: "gone", deletedAt: new Date() },
        });
        const organization = await client.organization.create({
            data: { id: crypto.randomUUID(), name: "Acme", slug: `acme-${crypto.randomUUID()}`, createdAt: new Date() },
        });
        await client.member.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                userId: member.userId,
                role: "member",
                createdAt: new Date(),
            },
        });

        const [overview, users, team, user, detail] = await Promise.all([
            platformOperatorService.getOverview(owner),
            platformOperatorService.listUsers(owner),
            platformOperatorService.listPlatformTeam(owner),
            platformOperatorService.getUser(owner, member.userId),
            platformOperatorService.getOrganization(owner, organization.id),
        ]);

        expect(users.map(({ email }) => email).sort()).toEqual(["member@example.com", "owner@example.com"]);
        expect(overview.counts.users).toBe(users.length);
        expect(overview.counts.activeSessions).toBe(2);
        expect(users.find(({ email }) => email === "member@example.com")?._count.sessions).toBe(1);
        expect(team.members[0]._count.sessions).toBe(1);
        expect(user?.sessions).toHaveLength(1);
        expect(detail?.members[0].user._count.sessions).toBe(1);

        // Ending sessions counts the ones that were still active.
        expect(
            await platformOperatorService.revokeUserSessions(owner, member.userId, "Lost laptop", testConfirmation()),
        ).toBe(1);
        expect(await client.session.count({ where: { userId: member.userId } })).toBe(0);
    });
});
