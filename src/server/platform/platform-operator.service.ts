import { createHash, randomBytes } from "node:crypto";
import type { Prisma, User } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import { auth } from "@/server/auth/better-auth";
import userGroupService from "@/server/auth/user-group.service";
import { isEmailDeliveryEnabled } from "@/server/config/platform-config";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import {
    canManagePlatform,
    canManagePlatformTeam,
    isPlatformRole,
    type PlatformRole,
} from "@/shared/utils/platform-role.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { cutOperationsPage, type OperationsCursor, operationsRead } from "./operations-page.utils";
import { requireCurrentOperator } from "./operator-access.utils";
import platformAuditService from "./platform-audit.service";
import type { OperatorConfirmation } from "./platform-step-up.service";
import { gatewayDown } from "./worker-heartbeat.utils";

type RequestContext = { ipAddress?: string; userAgent?: string };
const ORGANIZATION_ROLES = ["owner", "admin", "member"] as const;
type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const PLATFORM_OWNER_LOCK = "fastploy:platform-owner";
/** Every session count in the console counts only these. */
const activeSessions = () => ({ expiresAt: { gt: new Date() } });

async function lockInvariant(transaction: Prisma.TransactionClient, key: string) {
    await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

async function requireAnotherPlatformOwner(transaction: Prisma.TransactionClient) {
    const ownerCount = await transaction.user.count({
        where: { role: "platform_owner", banned: false, deletedAt: null },
    });
    if (ownerCount <= 1) throw new ServiceException("Keep at least one active platform owner.");
}

async function requireAnotherOrganizationOwner(
    transaction: Prisma.TransactionClient,
    organizationId: string,
    message = "Keep at least one Organization owner.",
) {
    const ownerCount = await transaction.member.count({ where: { organizationId, role: "owner" } });
    if (ownerCount <= 1) throw new ServiceException(message);
}

async function withCurrentOwner<T>(
    session: PlatformSession,
    operation: (transaction: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
    return dataAccess.client.$transaction(async (transaction) => {
        await lockInvariant(transaction, PLATFORM_OWNER_LOCK);
        await requireCurrentOperator(
            transaction,
            session,
            canManagePlatformTeam,
            "Your platform owner access changed. Sign in again.",
        );
        return operation(transaction);
    });
}

function requireReader(session: PlatformSession) {
    if (!isPlatformRole(session.role)) throw new ServiceException("You don't have access to this.");
}

function requireManager(session: PlatformSession) {
    if (!canManagePlatform(session.role)) throw new ServiceException("Your platform role can only view.");
    if (!session.twoFactorEnabled) {
        throw new ServiceException("Turn on two-factor authentication to make changes here.");
    }
}

function requireOwner(session: PlatformSession) {
    if (!canManagePlatformTeam(session.role)) throw new ServiceException("Only platform owners can do this.");
    if (!session.twoFactorEnabled) {
        throw new ServiceException("Turn on two-factor authentication to manage platform access.");
    }
}

class PlatformOperatorService {
    async requireReaderAccess(session: PlatformSession) {
        requireReader(session);
    }

    async requireManagerAccess(session: PlatformSession) {
        requireManager(session);
        await dataAccess.client.$transaction((transaction) =>
            requireCurrentOperator(
                transaction,
                session,
                canManagePlatform,
                "Your platform access changed. Sign in again.",
            ),
        );
    }

    private getOverviewCounts() {
        return Promise.all([
            dataAccess.client.organization.count(),
            dataAccess.client.user.count({ where: { deletedAt: null } }),
            dataAccess.client.compute.count(),
            dataAccess.client.app.count(),
            dataAccess.client.project.count(),
            dataAccess.client.session.count({ where: activeSessions() }),
            dataAccess.client.organization.count({ where: { platformStatus: "SUSPENDED" } }),
            dataAccess.client.user.count({ where: { banned: true, deletedAt: null } }),
            dataAccess.client.computeNode.count({ where: { status: "ACTIVE" } }),
        ]);
    }

    async getOverview(session: PlatformSession) {
        requireReader(session);
        const [
            [
                organizations,
                users,
                computes,
                apps,
                projects,
                activeSessions,
                suspendedOrganizations,
                bannedUsers,
                activeServers,
            ],
            computeStatus,
            recentAudit,
        ] = await Promise.all([
            this.getOverviewCounts(),
            this.getComputeStatus(),
            // A sensitive action is audited when asked for, at its two-factor confirmation and again when it ends;
            // the Overview shows the end, so each change reads once. Refused confirmations still show.
            dataAccess.client.platformAuditEvent.findMany({
                where: {
                    NOT: [{ action: { endsWith: ".requested" } }, { action: "operator.step_up", outcome: "SUCCESS" }],
                },
                orderBy: { createdAt: "desc" },
                take: 8,
            }),
        ]);
        return {
            counts: {
                organizations,
                users,
                computes,
                apps,
                projects,
                activeSessions,
                suspendedOrganizations,
                bannedUsers,
                activeServers,
            },
            computeStatus,
            recentAudit,
        };
    }

    async getComputeStatus() {
        const counts = await dataAccess.client.compute.groupBy({ by: ["status"], _count: { _all: true } });
        return counts.map(({ status, _count }) => ({ status, count: _count._all }));
    }

    listOrganizations(session: PlatformSession) {
        requireReader(session);
        return dataAccess.client.organization.findMany({
            orderBy: { createdAt: "desc" },
            include: { _count: { select: { members: true, compute: true, projects: true } } },
        });
    }

    listUsers(session: PlatformSession) {
        requireReader(session);
        return dataAccess.client.user.findMany({
            where: { deletedAt: null },
            orderBy: { createdAt: "desc" },
            select: {
                id: true,
                email: true,
                name: true,
                emailVerified: true,
                twoFactorEnabled: true,
                role: true,
                banned: true,
                banReason: true,
                banExpires: true,
                deletedAt: true,
                createdAt: true,
                updatedAt: true,
                _count: { select: { members: true, sessions: { where: activeSessions() } } },
            },
        });
    }

    getUser(session: PlatformSession, userId: string) {
        requireReader(session);
        return dataAccess.client.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                email: true,
                name: true,
                image: true,
                emailVerified: true,
                twoFactorEnabled: true,
                role: true,
                banned: true,
                banReason: true,
                banExpires: true,
                deletedAt: true,
                createdAt: true,
                updatedAt: true,
                accounts: {
                    select: { id: true, providerId: true, createdAt: true, updatedAt: true },
                    orderBy: { createdAt: "asc" },
                },
                sessions: {
                    where: activeSessions(),
                    select: {
                        id: true,
                        createdAt: true,
                        updatedAt: true,
                        expiresAt: true,
                        ipAddress: true,
                        userAgent: true,
                        activeOrganizationId: true,
                    },
                    orderBy: { updatedAt: "desc" },
                },
                members: {
                    select: {
                        id: true,
                        role: true,
                        createdAt: true,
                        organization: {
                            select: { id: true, name: true, slug: true, platformStatus: true },
                        },
                    },
                    orderBy: { createdAt: "asc" },
                },
            },
        });
    }

    getOrganization(session: PlatformSession, organizationId: string) {
        requireReader(session);
        return dataAccess.client.organization.findUnique({
            where: { id: organizationId },
            include: {
                members: {
                    orderBy: [{ role: "asc" }, { createdAt: "asc" }],
                    include: {
                        user: {
                            select: {
                                id: true,
                                name: true,
                                email: true,
                                role: true,
                                banned: true,
                                deletedAt: true,
                                twoFactorEnabled: true,
                                _count: { select: { sessions: { where: activeSessions() } } },
                            },
                        },
                    },
                },
                _count: {
                    select: {
                        members: true,
                        invitations: true,
                        compute: true,
                        projects: true,
                        environments: true,
                        restApiKeys: true,
                    },
                },
            },
        });
    }

    listComputes(session: PlatformSession) {
        requireReader(session);
        return dataAccess.client.compute.findMany({
            orderBy: { createdAt: "desc" },
            include: {
                organization: { select: { name: true, slug: true } },
                // The Server heard from last says when the Compute was.
                nodes: {
                    orderBy: { lastSeenAt: { sort: "desc", nulls: "last" } },
                    take: 1,
                    select: { lastSeenAt: true },
                },
                _count: { select: { nodes: true, environments: true } },
            },
        });
    }

    async listOperations(session: PlatformSession, cursor?: OperationsCursor) {
        requireReader(session);
        const [appDeployments, stackDeployments, backupRuns, restoreRuns, lifecycleOperations] = await Promise.all([
            dataAccess.client.appDeployment.findMany({
                ...operationsRead("appDeployments", cursor),
                select: {
                    id: true,
                    appId: true,
                    status: true,
                    trigger: true,
                    errorMessage: true,
                    createdAt: true,
                    app: { select: { name: true, project: { select: { organization: { select: { name: true } } } } } },
                },
            }),
            dataAccess.client.stackDeployment.findMany({
                ...operationsRead("stackDeployments", cursor),
                include: { stack: { select: { name: true, organizationId: true } } },
            }),
            dataAccess.client.backupRun.findMany({
                ...operationsRead("backupRuns", cursor),
                include: {
                    organization: { select: { name: true } },
                    policy: { select: { name: true, app: { select: { name: true } } } },
                },
            }),
            dataAccess.client.restoreRun.findMany({
                ...operationsRead("restoreRuns", cursor),
                include: {
                    organization: { select: { name: true } },
                    targetApp: { select: { name: true } },
                    targetVolume: { select: { containerMountPath: true, app: { select: { name: true } } } },
                },
            }),
            dataAccess.client.stackLifecycleOperation.findMany({
                ...operationsRead("lifecycleOperations", cursor),
                include: { stack: { select: { name: true, organizationId: true } } },
            }),
        ]);
        return cutOperationsPage({ appDeployments, stackDeployments, backupRuns, restoreRuns, lifecycleOperations });
    }

    listAuditEvents(session: PlatformSession) {
        requireReader(session);
        // Metadata, user agents and request IDs stay on the server: the log shows only these columns.
        return dataAccess.client.platformAuditEvent.findMany({
            orderBy: { createdAt: "desc" },
            take: 500,
            select: {
                id: true,
                action: true,
                actorEmail: true,
                actorRole: true,
                outcome: true,
                targetType: true,
                targetId: true,
                reason: true,
                ipAddress: true,
                createdAt: true,
            },
        });
    }

    listPlatformTeam(session: PlatformSession) {
        requireReader(session);
        return Promise.all([
            dataAccess.client.user.findMany({
                where: {
                    role: { in: ["platform_owner", "platform_operator", "platform_support", "platform_auditor"] },
                },
                orderBy: [{ role: "asc" }, { email: "asc" }],
                select: {
                    id: true,
                    email: true,
                    name: true,
                    role: true,
                    twoFactorEnabled: true,
                    banned: true,
                    createdAt: true,
                },
            }),
            dataAccess.client.platformInvitation.findMany({
                orderBy: { createdAt: "desc" },
                take: 100,
                select: {
                    id: true,
                    email: true,
                    role: true,
                    expiresAt: true,
                    acceptedAt: true,
                    revokedAt: true,
                    createdAt: true,
                },
            }),
        ]).then(([members, invitations]) => ({ members, invitations }));
    }

    async getHealth(session: PlatformSession) {
        requireReader(session);
        const startedAt = performance.now();
        await dataAccess.client.$queryRaw`SELECT 1`;
        const databaseLatencyMs = Math.round(performance.now() - startedAt);
        const requiredConfig = [
            "DATABASE_URL",
            "BETTER_AUTH_SECRET",
            "PUBLIC_URL",
            "FP_ENCRYPTION_KEY",
            "FP_AGENT_GATEWAY_KEY",
        ].map((key) => ({ key, configured: !!process.env[key] }));
        const [computeHealth, heartbeat] = await Promise.all([
            dataAccess.client.compute.groupBy({ by: ["status"], _count: { _all: true } }),
            dataAccess.client.workerHeartbeat.findFirst({
                orderBy: { beatAt: "desc" },
                select: { beatAt: true, gatewayUnreachableSince: true },
            }),
        ]);
        const generatedAt = new Date();
        return {
            database: { status: "HEALTHY", latencyMs: databaseLatencyMs },
            config: requiredConfig,
            computeHealth: computeHealth.map((item) => ({ status: item.status, count: item._count._all })),
            // The worker reaches every Compute through the API's Agent gateway; its heartbeat says since when it has not.
            worker: heartbeat && {
                ...heartbeat,
                gatewayDown: gatewayDown(heartbeat.gatewayUnreachableSince, generatedAt),
            },
            generatedAt,
        };
    }

    async setOrganizationStatus(
        session: PlatformSession,
        organizationId: string,
        status: "ACTIVE" | "SUSPENDED",
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireManager(session);
        const organization = await dataAccess.client.organization.findUnique({ where: { id: organizationId } });
        if (!organization) throw new ServiceException("Organization not found.");
        const normalizedReason = normalizeReason(reason);
        await dataAccess.client.$transaction(async (transaction) => {
            await lockInvariant(transaction, PLATFORM_OWNER_LOCK);
            await requireCurrentOperator(
                transaction,
                session,
                canManagePlatform,
                "Your platform access changed. Sign in again.",
            );
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.organization.update({
                where: { id: organizationId },
                data: {
                    platformStatus: status,
                    suspendedAt: status === "SUSPENDED" ? new Date() : null,
                    suspendedReason: status === "SUSPENDED" ? normalizedReason : null,
                },
            });
            if (status === "SUSPENDED") {
                await transaction.session.deleteMany({ where: { activeOrganizationId: organizationId } });
            }
            await platformAuditService.record(
                {
                    actor: session,
                    action: status === "SUSPENDED" ? "organization.suspend" : "organization.resume",
                    targetType: "ORGANIZATION",
                    targetId: organizationId,
                    organizationId,
                    reason: normalizedReason,
                    ...confirmation.request,
                },
                transaction,
            );
        });
    }

    async setUserBan(
        session: PlatformSession,
        userId: string,
        banned: boolean,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireManager(session);
        if (session.userId === userId) throw new ServiceException("You can't suspend your own account.");
        const normalizedReason = normalizeReason(reason);
        await dataAccess.client.$transaction(async (transaction) => {
            await lockInvariant(transaction, PLATFORM_OWNER_LOCK);
            await requireCurrentOperator(
                transaction,
                session,
                canManagePlatform,
                "Your platform access changed. Sign in again.",
            );
            const target = await transaction.user.findUnique({ where: { id: userId } });
            if (!target) throw new ServiceException("Account not found.");
            if (target.deletedAt) throw new ServiceException("This account is deleted, so it can't change.");
            if (target.role === "platform_owner") {
                await requireCurrentOperator(
                    transaction,
                    session,
                    canManagePlatformTeam,
                    "Your platform owner access changed. Sign in again.",
                );
                if (banned && !target.banned) await requireAnotherPlatformOwner(transaction);
            }
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.user.update({
                where: { id: userId },
                data: { banned, banReason: banned ? normalizedReason : null, banExpires: null },
            });
            await transaction.session.deleteMany({ where: { userId } });
            await platformAuditService.record(
                {
                    actor: session,
                    action: banned ? "user.suspend" : "user.restore",
                    targetType: "USER",
                    targetId: userId,
                    reason: normalizedReason,
                    metadata: { targetEmail: target.email },
                    ...confirmation.request,
                },
                transaction,
            );
        });
    }

    async revokeUserSessions(
        session: PlatformSession,
        userId: string,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireManager(session);
        if (session.userId === userId) {
            throw new ServiceException("Sign out your own sessions in Settings > Account and security.");
        }
        const normalizedReason = normalizeReason(reason);
        return dataAccess.client.$transaction(async (transaction) => {
            await lockInvariant(transaction, PLATFORM_OWNER_LOCK);
            await requireCurrentOperator(
                transaction,
                session,
                canManagePlatform,
                "Your platform access changed. Sign in again.",
            );
            const target = await requireActiveUser(transaction, userId);
            if (target.role === "platform_owner")
                await requireCurrentOperator(
                    transaction,
                    session,
                    canManagePlatformTeam,
                    "Your platform owner access changed. Sign in again.",
                );
            const active = await transaction.session.count({ where: { userId, ...activeSessions() } });
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.session.deleteMany({ where: { userId } });
            await platformAuditService.record(
                {
                    actor: session,
                    action: "user.sessions.revoke",
                    targetType: "USER",
                    targetId: userId,
                    reason: normalizedReason,
                    metadata: { targetEmail: target.email, revokedSessions: active },
                    ...confirmation.request,
                },
                transaction,
            );
            return active;
        });
    }

    async setUserEmailVerified(
        session: PlatformSession,
        userId: string,
        verified: boolean,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireOwner(session);
        if (session.userId === userId)
            throw new ServiceException("Ask another owner to change your email verification.");
        const normalizedReason = normalizeReason(reason);
        await withCurrentOwner(session, async (transaction) => {
            const target = await requireActiveUser(transaction, userId);
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.user.update({ where: { id: userId }, data: { emailVerified: verified } });
            await transaction.session.deleteMany({ where: { userId } });
            // Reset links and trusted devices hold the user ID; their identifiers are hashed.
            await transaction.verification.deleteMany({ where: { value: userId } });
            await platformAuditService.record(
                {
                    actor: session,
                    action: verified ? "user.email.verify" : "user.email.unverify",
                    targetType: "USER",
                    targetId: userId,
                    reason: normalizedReason,
                    metadata: { targetEmail: target.email, previousValue: target.emailVerified },
                    ...confirmation.request,
                },
                transaction,
            );
        });
    }

    async resetUserTwoFactor(
        session: PlatformSession,
        userId: string,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireOwner(session);
        if (session.userId === userId)
            throw new ServiceException("Ask another owner to reset your two-factor authentication.");
        const normalizedReason = normalizeReason(reason);
        await withCurrentOwner(session, async (transaction) => {
            const target = await requireActiveUser(transaction, userId);
            if (!target.twoFactorEnabled)
                throw new ServiceException("Two-factor authentication is already off for this account.");
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.twoFactor.deleteMany({ where: { userId } });
            await transaction.user.update({ where: { id: userId }, data: { twoFactorEnabled: false } });
            await transaction.session.deleteMany({ where: { userId } });
            await platformAuditService.record(
                {
                    actor: session,
                    action: "user.two_factor.reset",
                    targetType: "USER",
                    targetId: userId,
                    reason: normalizedReason,
                    metadata: { targetEmail: target.email },
                    ...confirmation.request,
                },
                transaction,
            );
        });
    }

    /** Emails the user a reset link. Operators never choose or see a password. */
    async sendPasswordReset(
        session: PlatformSession,
        userId: string,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireManager(session);
        if (session.userId === userId) throw new ServiceException("Reset your own password from the sign-in page.");
        if (!isEmailDeliveryEnabled()) throw new ServiceException("Email isn't set up on this Fastploy yet.");
        const normalizedReason = normalizeReason(reason);
        const target = await dataAccess.client.$transaction(async (transaction) => {
            await requireCurrentOperator(
                transaction,
                session,
                canManagePlatform,
                "Your platform access changed. Sign in again.",
            );
            const target = await requireActiveUser(transaction, userId);
            await confirmation.spend(transaction);
            await platformAuditService.record(
                {
                    actor: session,
                    action: "user.password_reset.send",
                    targetType: "USER",
                    targetId: userId,
                    reason: normalizedReason,
                    metadata: { targetEmail: target.email },
                    ...confirmation.request,
                },
                transaction,
            );
            return target;
        });
        await auth.api.requestPasswordReset({ body: { email: target.email } });
    }

    async setOrganizationMemberRole(
        session: PlatformSession,
        memberId: string,
        role: OrganizationRole,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireManager(session);
        if (!ORGANIZATION_ROLES.includes(role)) throw new ServiceException("Choose Owner, Admin or Member.");
        const normalizedReason = normalizeReason(reason);
        const organizationId = await withManagedMember(session, memberId, async (transaction, member) => {
            if (member.role === "owner" && role !== "owner") {
                await requireAnotherOrganizationOwner(transaction, member.organizationId);
            }
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            // The same role model as the Team page: owners and admins need no group, and a member has one.
            const userGroupId = await userGroupService.groupAfterRoleChange(transaction, member, role);
            await transaction.member.update({ where: { id: memberId }, data: { role, userGroupId } });
            await transaction.session.deleteMany({
                where: { userId: member.userId, activeOrganizationId: member.organizationId },
            });
            await platformAuditService.record(
                {
                    actor: session,
                    action: "organization.member.role.change",
                    targetType: "ORGANIZATION_MEMBER",
                    targetId: memberId,
                    organizationId: member.organizationId,
                    reason: normalizedReason,
                    metadata: {
                        targetEmail: member.user.email,
                        previousRole: member.role,
                        newRole: role,
                    },
                    ...confirmation.request,
                },
                transaction,
            );
            return member.organizationId;
        });
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "members" });
    }

    async removeOrganizationMember(
        session: PlatformSession,
        memberId: string,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireManager(session);
        const normalizedReason = normalizeReason(reason);
        await withManagedMember(session, memberId, async (transaction, member) => {
            if (member.role === "owner") {
                await requireAnotherOrganizationOwner(
                    transaction,
                    member.organizationId,
                    "Keep at least one Organization owner: add another owner first.",
                );
            }
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.restApiKey.deleteMany({
                where: { userId: member.userId, organizationId: member.organizationId },
            });
            await transaction.gitHubIntegrationState.deleteMany({
                where: { userId: member.userId, organizationId: member.organizationId },
            });
            await transaction.session.deleteMany({
                where: { userId: member.userId, activeOrganizationId: member.organizationId },
            });
            await transaction.member.delete({ where: { id: memberId } });
            liveChanges.publish({ topic: "organization", id: member.organizationId, kind: "members" });
            await platformAuditService.record(
                {
                    actor: session,
                    action: "organization.member.remove",
                    targetType: "ORGANIZATION_MEMBER",
                    targetId: memberId,
                    organizationId: member.organizationId,
                    reason: normalizedReason,
                    metadata: { targetEmail: member.user.email, previousRole: member.role },
                    ...confirmation.request,
                },
                transaction,
            );
        });
    }

    async deleteUserAccount(
        session: PlatformSession,
        userId: string,
        confirmationEmail: string,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireOwner(session);
        if (session.userId === userId) throw new ServiceException("Ask another owner to delete your account.");
        const normalizedReason = normalizeReason(reason);
        await withCurrentOwner(session, async (transaction) => {
            const target = await requireActiveUser(transaction, userId);
            if (confirmationEmail.trim().toLowerCase() !== target.email.toLowerCase()) {
                throw new ServiceException("Type the account's email address to confirm.");
            }
            if (target.role === "platform_owner") await requireAnotherPlatformOwner(transaction);
            const ownerMemberships = await transaction.member.findMany({
                where: { userId, role: "owner" },
                select: { organizationId: true },
                orderBy: { organizationId: "asc" },
            });
            for (const membership of ownerMemberships) {
                // Runs on one interactive transaction connection and takes advisory locks in organization order so concurrent deletions cannot deadlock
                await lockInvariant(transaction, `fastploy:organization-owner:${membership.organizationId}`);
                await requireAnotherOrganizationOwner(transaction, membership.organizationId);
            }
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await eraseUserData(transaction, target);
            await platformAuditService.record(
                {
                    actor: session,
                    action: "user.delete",
                    targetType: "USER",
                    targetId: userId,
                    reason: normalizedReason,
                    metadata: { previousRole: target.role, deletionMode: "ERASURE" },
                    ...confirmation.request,
                },
                transaction,
            );
        });
    }

    async setPlatformRole(
        session: PlatformSession,
        userId: string,
        role: PlatformRole | "user",
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireOwner(session);
        if (session.userId === userId) throw new ServiceException("Ask another owner to change your platform role.");
        if (role !== "user" && !isPlatformRole(role)) throw new ServiceException("Choose a platform role.");
        const normalizedReason = normalizeReason(reason);
        await withCurrentOwner(session, async (transaction) => {
            const target = await transaction.user.findUnique({ where: { id: userId } });
            if (!target) throw new ServiceException("Account not found.");
            if (target.deletedAt)
                throw new ServiceException("This account is deleted, so it can't get platform access.");
            if (target.role === "platform_owner" && role !== "platform_owner") {
                await requireAnotherPlatformOwner(transaction);
            }
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.user.update({ where: { id: userId }, data: { role } });
            await transaction.session.deleteMany({ where: { userId } });
            await platformAuditService.record(
                {
                    actor: session,
                    action: "platform.role.change",
                    targetType: "USER",
                    targetId: userId,
                    reason: normalizedReason,
                    metadata: { previousRole: target.role, newRole: role, targetEmail: target.email },
                    ...confirmation.request,
                },
                transaction,
            );
        });
    }

    async invitePlatformMember(
        session: PlatformSession,
        email: string,
        role: PlatformRole,
        confirmation: OperatorConfirmation,
    ) {
        requireOwner(session);
        if (!isPlatformRole(role)) throw new ServiceException("Choose a platform role.");
        const normalizedEmail = email.trim().toLowerCase();
        const existingUser = await dataAccess.client.user.findUnique({ where: { email: normalizedEmail } });
        if (existingUser && isPlatformRole(existingUser.role)) {
            throw new ServiceException("This account already has platform access.");
        }
        const token = randomBytes(32).toString("base64url");
        const invitation = await withCurrentOwner(session, async (transaction) => {
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.platformInvitation.updateMany({
                where: { email: normalizedEmail, acceptedAt: null, revokedAt: null },
                data: { revokedAt: new Date() },
            });
            const created = await transaction.platformInvitation.create({
                data: {
                    email: normalizedEmail,
                    role,
                    tokenHash: hashToken(token),
                    invitedByUserId: session.userId,
                    expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1_000),
                },
            });
            await platformAuditService.record(
                {
                    actor: session,
                    action: "platform.invitation.create",
                    targetType: "PLATFORM_INVITATION",
                    targetId: created.id,
                    metadata: { email: normalizedEmail, role },
                    ...confirmation.request,
                },
                transaction,
            );
            return created;
        });
        return { invitation, token };
    }

    async revokePlatformInvitation(
        session: PlatformSession,
        invitationId: string,
        reason: string,
        confirmation: OperatorConfirmation,
    ) {
        requireOwner(session);
        const normalizedReason = normalizeReason(reason);
        await withCurrentOwner(session, async (transaction) => {
            const invitation = await transaction.platformInvitation.findUnique({ where: { id: invitationId } });
            if (!invitation) throw new ServiceException("Invitation not found.");
            if (invitation.acceptedAt) throw new ServiceException("This invitation was already accepted.");
            if (invitation.revokedAt) throw new ServiceException("This invitation was already revoked.");
            // Spent before the change writes anything: a write can end the operator's own session.
            await confirmation.spend(transaction);
            await transaction.platformInvitation.update({
                where: { id: invitationId },
                data: { revokedAt: new Date() },
            });
            await platformAuditService.record(
                {
                    actor: session,
                    action: "platform.invitation.revoke",
                    targetType: "PLATFORM_INVITATION",
                    targetId: invitationId,
                    reason: normalizedReason,
                    metadata: { email: invitation.email, role: invitation.role },
                    ...confirmation.request,
                },
                transaction,
            );
        });
    }

    /** The session that accepts stays signed in, now with the platform role; the account's other sessions end. */
    async acceptInvitation(
        identity: { userId: string; email: string; sessionId: string },
        token: string,
        context: RequestContext,
    ) {
        const tokenHash = hashToken(token.trim());
        await dataAccess.client.$transaction(async (transaction) => {
            await lockInvariant(transaction, PLATFORM_OWNER_LOCK);
            const invitation = await transaction.platformInvitation.findUnique({ where: { tokenHash } });
            if (!invitation || invitation.revokedAt || invitation.acceptedAt || invitation.expiresAt <= new Date()) {
                throw new ServiceException("This invitation link no longer works. Ask for a new one.");
            }
            const user = await transaction.user.findUnique({ where: { id: identity.userId } });
            if (!user || user.deletedAt || user.banned)
                throw new ServiceException("This account can't accept invitations.");
            const normalizedEmail = identity.email.trim().toLowerCase();
            if (user.email.toLowerCase() !== normalizedEmail || invitation.email !== normalizedEmail) {
                throw new ServiceException("Sign in with the invited email address.");
            }
            if (!isPlatformRole(invitation.role))
                throw new ServiceException("This invitation has a role that no longer exists. Ask for a new one.");
            await transaction.platformInvitation.update({
                where: { id: invitation.id },
                data: { acceptedAt: new Date(), acceptedByUserId: identity.userId },
            });
            await transaction.user.update({ where: { id: identity.userId }, data: { role: invitation.role } });
            await transaction.session.deleteMany({
                where: { userId: identity.userId, id: { not: identity.sessionId } },
            });
            await transaction.platformAuditEvent.create({
                data: {
                    actorUserId: identity.userId,
                    actorEmail: identity.email,
                    actorRole: invitation.role,
                    action: "platform.invitation.accept",
                    targetType: "PLATFORM_INVITATION",
                    targetId: invitation.id,
                    outcome: "SUCCESS",
                    ipAddress: context.ipAddress?.slice(0, 128),
                    userAgent: context.userAgent?.slice(0, 500),
                },
            });
        });
    }
}

const platformOperatorService = new PlatformOperatorService();
export default platformOperatorService;

function normalizeReason(reason: string): string {
    const normalized = reason.trim();
    if (normalized.length < 8) throw new ServiceException("Give a reason of at least 8 characters.");
    return normalized;
}

async function requireActiveUser(transaction: Prisma.TransactionClient, userId: string) {
    const target = await transaction.user.findUnique({ where: { id: userId } });
    if (!target || target.deletedAt) throw new ServiceException("Account not found.");
    return target;
}

type ManagedMember = Prisma.MemberGetPayload<{
    include: { user: { select: { email: true; deletedAt: true } } };
}>;

async function withManagedMember<T>(
    session: PlatformSession,
    memberId: string,
    operation: (transaction: Prisma.TransactionClient, member: ManagedMember) => Promise<T>,
): Promise<T> {
    return dataAccess.client.$transaction(async (transaction) => {
        await lockInvariant(transaction, PLATFORM_OWNER_LOCK);
        await requireCurrentOperator(
            transaction,
            session,
            canManagePlatform,
            "Your platform access changed. Sign in again.",
        );
        const member = await transaction.member.findUnique({
            where: { id: memberId },
            include: { user: { select: { email: true, deletedAt: true } } },
        });
        if (!member || member.user.deletedAt) throw new ServiceException("Member not found.");
        // Platform access must not become a way to raise one's own role inside a customer's Organization.
        if (member.userId === session.userId)
            throw new ServiceException("Ask another platform operator to change your own Organization membership.");
        await lockInvariant(transaction, `fastploy:organization-owner:${member.organizationId}`);
        return operation(transaction, member);
    });
}

async function eraseUserData(transaction: Prisma.TransactionClient, target: Pick<User, "id" | "email">) {
    const userId = target.id;
    const erasedEmail = `deleted+${target.id}@deleted.fastploy.invalid`;
    await transaction.account.deleteMany({ where: { userId } });
    await transaction.session.deleteMany({ where: { userId } });
    await transaction.twoFactor.deleteMany({ where: { userId } });
    await transaction.restApiKey.deleteMany({ where: { userId } });
    await transaction.gitHubIntegrationState.deleteMany({ where: { userId } });
    await transaction.member.deleteMany({ where: { userId } });
    // Reset links and trusted devices hold the user ID; their identifiers are hashed.
    await transaction.verification.deleteMany({ where: { value: userId } });
    await transaction.invitation.deleteMany({ where: { email: target.email } });
    await transaction.platformInvitation.updateMany({
        where: { email: target.email },
        data: { email: erasedEmail, revokedAt: new Date() },
    });
    await transaction.platformAuditEvent.updateMany({
        where: { actorUserId: userId },
        data: { actorEmail: null },
    });
    await transaction.$executeRaw`
        UPDATE "platform_audit_event"
        SET "metadata" = "metadata" - 'targetEmail'
        WHERE "metadata" ->> 'targetEmail' = ${target.email}
    `;
    await transaction.user.update({
        where: { id: userId },
        data: {
            name: "Deleted user",
            email: erasedEmail,
            image: null,
            emailVerified: false,
            twoFactorEnabled: false,
            role: "user",
            banned: true,
            banReason: "Account permanently deleted",
            banExpires: null,
            deletedAt: new Date(),
        },
    });
}
