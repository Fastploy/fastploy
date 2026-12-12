import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { hashPassword } from "better-auth/crypto";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserExtended } from "@/shared/model/user-extended.model";
import { isOrganizationAdmin } from "@/shared/utils/organization-member.utils";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";
import { memberGroupData } from "./user-group.service";

function personalOrganizationName(email: string): string {
    const localPart = email.split("@")[0]?.trim();
    return localPart ? `${localPart}'s Organization` : "My Organization";
}

function organizationSlug(source: string): string {
    const prefix = source
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 36);
    return `${prefix || "organization"}-${randomBytes(4).toString("hex")}`;
}

/**
 * Sign-up asks for a name; an account made without one, such as the development account, starts with the email's
 * first part.
 */
function accountName(email: string, name: string | undefined) {
    return name?.trim() || email.split("@")[0] || email;
}

type NewAccount = { name?: string; emailVerified?: boolean };

async function createAccount(
    transaction: Prisma.TransactionClient,
    email: string,
    passwordHash: string,
    { name, emailVerified = false }: NewAccount,
) {
    const userId = randomUUID();
    const user = await transaction.user.create({
        data: { id: userId, name: accountName(email, name), email, emailVerified },
    });
    await transaction.account.create({
        data: { id: randomUUID(), accountId: userId, providerId: "credential", userId, password: passwordHash },
    });
    return user;
}

async function createOwnedOrganization(
    transaction: Prisma.TransactionClient,
    user: { id: string; email: string },
    organizationName: string | undefined,
) {
    const chosenName = organizationName?.trim();
    const organizationId = randomUUID();
    const organization = await transaction.organization.create({
        data: {
            id: organizationId,
            name: chosenName || personalOrganizationName(user.email),
            slug: organizationSlug(chosenName || user.email.split("@")[0] || ""),
            createdAt: new Date(),
        },
    });
    await transaction.userGroup.create({ data: memberGroupData(organizationId) });
    await transaction.member.create({
        data: { id: randomUUID(), organizationId, userId: user.id, role: "owner", createdAt: new Date() },
    });
    return organization;
}

class UserService {
    async seedDevelopmentAccount() {
        if (process.env.NODE_ENV === "production" || process.env.FP_SEED_DEVELOPMENT_ACCOUNT !== "true") {
            return null;
        }
        const email = process.env.FP_DEV_ACCOUNT_EMAIL?.trim().toLowerCase();
        const password = process.env.FP_DEV_ACCOUNT_PASSWORD;
        if (!email?.includes("@")) throw new Error("FP_DEV_ACCOUNT_EMAIL must be a valid email address.");
        if (!password || password.length < 12) {
            throw new Error("FP_DEV_ACCOUNT_PASSWORD must contain at least 12 characters.");
        }

        const existing = await dataAccess.client.user.findUnique({
            where: { email },
            include: {
                members: { include: { organization: true }, orderBy: { createdAt: "asc" } },
            },
        });
        if (!existing) return this.registerUser(email, password, { emailVerified: true });

        const membership = existing.members[0];
        if (!membership) throw new Error(`Development account ${email} has no Organization.`);
        return {
            user: existing,
            organization: membership.organization,
        };
    }

    async registerUser(
        email: string,
        password: string,
        { organizationName, ...account }: NewAccount & { organizationName?: string } = {},
    ) {
        const passwordHash = await hashPassword(password);
        const created = await dataAccess.client.$transaction(async (transaction) => {
            const user = await createAccount(transaction, email, passwordHash, account);
            const organization = await createOwnedOrganization(transaction, user, organizationName);
            return { user, organization };
        });
        return created;
    }

    /** Such as a person whose invitation was revoked after they signed up. */
    async createOrganizationForUser(userId: string, email: string, organizationName?: string) {
        const organization = await dataAccess.client.$transaction(async (transaction) => {
            if ((await transaction.member.count({ where: { userId } })) > 0) {
                throw new ServiceException("You already belong to an Organization.");
            }
            return createOwnedOrganization(transaction, { id: userId, email }, organizationName);
        });
        return organization;
    }

    /** An invited person's account has no Organization of its own: they join by accepting the invitation. */
    async registerInvitedUser(email: string, password: string, account: NewAccount = {}) {
        const passwordHash = await hashPassword(password);
        const user = await dataAccess.client.$transaction((transaction) =>
            createAccount(transaction, email, passwordHash, account),
        );
        return { user };
    }

    async pendingInvitations(email: string): Promise<{ id: string; organizationName: string }[]> {
        const invitations = await dataAccess.client.invitation.findMany({
            where: {
                email: { equals: email, mode: "insensitive" },
                status: "pending",
                expiresAt: { gt: new Date() },
            },
            select: { id: true, organization: { select: { name: true } } },
            orderBy: { createdAt: "desc" },
        });
        return invitations.map(({ id, organization }) => ({ id, organizationName: organization.name }));
    }

    async updateUser(userId: string, user: Prisma.UserUncheckedUpdateInput): Promise<void> {
        try {
            await dataAccess.client.user.update({ where: { id: userId }, data: user });
        } finally {
            await this.publishMemberChanges(userId);
        }
    }

    /** Team lists show each member's email, so every Organization the user belongs to refreshes its lists. */
    async publishMemberChanges(userId: string): Promise<void> {
        const memberships = await dataAccess.client.member.findMany({
            where: { userId },
            select: { organizationId: true },
        });
        for (const { organizationId } of memberships)
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "members" });
    }

    async getAllUsers(organizationId: string): Promise<UserExtended[]> {
        const members = await dataAccess.client.member.findMany({
            where: { organizationId },
            include: { user: true, userGroup: true },
            orderBy: { createdAt: "asc" },
        });
        return members.map((member) => ({
            id: member.userId,
            memberId: member.id,
            name: member.user.name,
            email: member.user.email,
            userGroupId: member.userGroupId,
            userGroup: member.userGroup,
            organizationRole: member.role,
            createdAt: member.createdAt,
            updatedAt: member.user.updatedAt,
        }));
    }

    async getUserById(organizationId: string, id: string): Promise<UserExtended> {
        const member = await dataAccess.client.member.findFirstOrThrow({
            where: { organizationId, userId: id },
            include: { user: true, userGroup: true },
        });
        return {
            id: member.userId,
            memberId: member.id,
            name: member.user.name,
            email: member.user.email,
            userGroupId: member.userGroupId,
            userGroup: member.userGroup,
            organizationRole: member.role,
            createdAt: member.createdAt,
            updatedAt: member.user.updatedAt,
        };
    }

    async emailInUse(email: string): Promise<boolean> {
        return (await dataAccess.client.user.count({ where: { email } })) > 0;
    }

    async getUserByEmail(email: string) {
        return dataAccess.client.user.findFirstOrThrow({ where: { email } });
    }

    /**
     * Admins and owners stay: an Organization keeps its last owner, and an admin leaves only after a change of role.
     */
    async removeMember(organizationId: string, userId: string): Promise<void> {
        const [member, memberCount, ownerCount] = await Promise.all([
            dataAccess.client.member.findUnique({
                where: { organizationId_userId: { organizationId, userId } },
                select: { role: true },
            }),
            dataAccess.client.member.count({ where: { organizationId } }),
            dataAccess.client.member.count({ where: { organizationId, role: "owner" } }),
        ]);
        if (!member) throw new ServiceException("Member not found.");
        if (memberCount <= 1) {
            throw new ServiceException("An Organization needs at least one member.");
        }
        if (member.role === "owner" && ownerCount <= 1)
            throw new ServiceException("Keep at least one Organization owner.");
        if (isOrganizationAdmin({ organizationRole: member.role })) {
            throw new ServiceException("Owners and admins can't be removed here.");
        }
        await dataAccess.client.member.delete({ where: { organizationId_userId: { organizationId, userId } } });
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "members" });
    }
}

const userService = new UserService();
export default userService;
