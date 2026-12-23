import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { RoleEditModel } from "@/shared/model/role-edit.model";
import { ADMIN_ACCESS, memberGroupName, organizationAdminRoles } from "@/shared/model/role-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserGroupExtended } from "@/shared/model/sim-session.model";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";

const rolePermissionsSelect = {
    projectId: true,
    project: { select: { apps: { select: { id: true, name: true } } } },
    createApps: true,
    deleteApps: true,
    writeApps: true,
    readApps: true,
    roleAppPermissions: true,
} satisfies Prisma.RoleProjectPermissionSelect;

const groupSelect = {
    name: true,
    id: true,
    organizationId: true,
    createdAt: true,
    updatedAt: true,
    canAccessBackups: true,
    everyProject: true,
    roleProjectPermissions: { select: rolePermissionsSelect },
} satisfies Prisma.UserGroupSelect;

const RESERVED_GROUP_NAMES = new Set(["owner", "admin", memberGroupName.toLowerCase()]);

export function memberGroupData(organizationId: string) {
    return { organizationId, name: memberGroupName, everyProject: true, canAccessBackups: false };
}

/** The same lock the operator console takes, so role changes from both sides never race. */
async function lockOrganizationRoles(transaction: Prisma.TransactionClient, organizationId: string) {
    const key = `fastploy:organization-owner:${organizationId}`;
    await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

async function requireAnotherAdmin(transaction: Prisma.TransactionClient, organizationId: string, userId: string) {
    const others = await transaction.member.count({
        where: { organizationId, role: { in: organizationAdminRoles }, userId: { not: userId } },
    });
    if (others === 0) throw new ServiceException("Keep at least one owner or admin.");
}

async function requireGroup(transaction: Prisma.TransactionClient, organizationId: string, id: string) {
    const group = await transaction.userGroup.findFirst({ where: { id, organizationId }, select: { id: true } });
    if (!group) throw new ServiceException("That group no longer exists.");
    return group.id;
}

async function withEveryProject<T extends UserGroupExtended>(group: T | null, organizationId: string) {
    if (!group?.everyProject) return group;
    const projects = await dataAccess.client.project.findMany({
        where: { organizationId },
        select: { id: true, apps: { select: { id: true, name: true } } },
    });
    return {
        ...group,
        roleProjectPermissions: projects.map((project) => ({
            projectId: project.id,
            project: { apps: project.apps },
            readApps: true,
            writeApps: true,
            createApps: false,
            deleteApps: false,
            roleAppPermissions: [],
        })),
    };
}

class UserGroupService {
    /** With the group that limits it, in one read. */
    async getMembership(where: Prisma.MemberWhereInput, orderBy?: Prisma.MemberOrderByWithRelationInput) {
        const member = await dataAccess.client.member.findFirst({
            where,
            orderBy,
            select: { organizationId: true, role: true, userGroup: { select: groupSelect } },
        });
        if (!member) return null;
        return { ...member, userGroup: await withEveryProject(member.userGroup, member.organizationId) };
    }

    async getRoleByUserMail(email: string, organizationId: string): Promise<UserGroupExtended | null> {
        const member = await this.getMembership({ organizationId, user: { email } });
        return member?.userGroup ?? null;
    }

    async saveWithPermissions(organizationId: string, item: RoleEditModel): Promise<void> {
        try {
            await dataAccess.client.$transaction(async (tx) => {
                await requireAllowedName(tx, organizationId, item);
                const projectIds = item.roleProjectPermissions.map((permission) => permission.projectId);
                const ownedProjectCount = await tx.project.count({
                    where: { id: { in: projectIds }, organizationId },
                });
                if (ownedProjectCount !== new Set(projectIds).size) {
                    throw new ServiceException("Choose Projects of this Organization.");
                }
                const appPermissions = item.roleProjectPermissions.flatMap(({ projectId, roleAppPermissions }) =>
                    roleAppPermissions.map(({ appId }) => ({ appId, projectId })),
                );
                const apps = await tx.app.findMany({
                    where: { id: { in: appPermissions.map(({ appId }) => appId) }, project: { organizationId } },
                    select: { id: true, projectId: true },
                });
                const projectOfApp = new Map(apps.map(({ id, projectId }) => [id, projectId]));
                if (appPermissions.some(({ appId, projectId }) => projectOfApp.get(appId) !== projectId)) {
                    throw new ServiceException("Choose Apps of this Organization.");
                }

                const savedRole = item.id
                    ? await tx.userGroup.update({
                          where: { id: item.id, organizationId },
                          data: { name: item.name, canAccessBackups: item.canAccessBackups },
                      })
                    : await tx.userGroup.create({
                          data: { organizationId, name: item.name, canAccessBackups: item.canAccessBackups },
                      });

                await tx.roleProjectPermission.deleteMany({ where: { userGroupId: savedRole.id } });
                const projectPermissions = item.roleProjectPermissions.map((permission) => ({
                    id: randomUUID(),
                    permission,
                }));
                await tx.roleProjectPermission.createMany({
                    data: projectPermissions.map(({ id, permission }) => {
                        const customAppPermissionsExist = permission.roleAppPermissions.length > 0;
                        return {
                            id,
                            userGroupId: savedRole.id,
                            projectId: permission.projectId,
                            createApps: customAppPermissionsExist ? false : permission.createApps,
                            deleteApps: customAppPermissionsExist ? false : permission.deleteApps,
                            writeApps: customAppPermissionsExist ? false : permission.writeApps,
                            readApps: permission.readApps,
                        };
                    }),
                });
                await tx.roleAppPermission.createMany({
                    data: projectPermissions.flatMap(({ id, permission }) =>
                        permission.roleAppPermissions.map((appPermission) => ({
                            ...appPermission,
                            roleProjectPermissionId: id,
                        })),
                    ),
                });
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "members" });
        }
    }

    async getAll(organizationId: string): Promise<UserGroupExtended[]> {
        return dataAccess.client.userGroup.findMany({
            where: { organizationId },
            include: { roleProjectPermissions: { select: rolePermissionsSelect } },
            orderBy: { name: "asc" },
        });
    }

    async getMemberGroup(organizationId: string) {
        return dataAccess.client.userGroup.findUniqueOrThrow({
            where: { organizationId_name: { organizationId, name: memberGroupName } },
        });
    }

    /** An owner keeps full access, and the Organization keeps at least one owner or admin. */
    async setMemberAccess(organizationId: string, userId: string, access: string): Promise<void> {
        try {
            await dataAccess.client.$transaction(async (tx) => {
                await lockOrganizationRoles(tx, organizationId);
                const member = await tx.member.findUnique({
                    where: { organizationId_userId: { organizationId, userId } },
                });
                if (!member) throw new ServiceException("Member not found.");
                if (member.role === "owner") throw new ServiceException("An owner's access can't be changed here.");
                const data =
                    access === ADMIN_ACCESS
                        ? { role: "admin", userGroupId: null }
                        : { role: "member", userGroupId: await requireGroup(tx, organizationId, access) };
                if (member.role === "admin" && data.role !== "admin")
                    await requireAnotherAdmin(tx, organizationId, userId);
                await tx.member.update({ where: { id: member.id }, data });
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "members" });
        }
    }

    async invitedGroupId(organizationId: string, userGroupId: string | null | undefined): Promise<string> {
        const group = userGroupId
            ? await dataAccess.client.userGroup.findFirst({ where: { id: userGroupId, organizationId } })
            : null;
        return group?.id ?? (await this.getMemberGroup(organizationId)).id;
    }

    async groupAfterRoleChange(
        transaction: Prisma.TransactionClient,
        member: { organizationId: string; userGroupId: string | null },
        role: string,
    ): Promise<string | null> {
        if (organizationAdminRoles.includes(role)) return null;
        if (member.userGroupId) return member.userGroupId;
        const memberGroup = await transaction.userGroup.findUnique({
            where: { organizationId_name: { organizationId: member.organizationId, name: memberGroupName } },
            select: { id: true },
        });
        return memberGroup?.id ?? null;
    }

    /** Its members would lose their access with it. */
    async deleteById(organizationId: string, id: string): Promise<void> {
        try {
            await dataAccess.client.$transaction(async (tx) => {
                // Nobody joins the group between counting its members and deleting it.
                await lockOrganizationRoles(tx, organizationId);
                await requireCustomGroup(tx, organizationId, id);
                const inGroup = await tx.member.count({ where: { organizationId, userGroupId: id } });
                if (inGroup > 0) {
                    const who = inGroup === 1 ? "1 member is" : `${inGroup} members are`;
                    throw new ServiceException(`${who} in this group. Give them another group first.`);
                }
                await tx.userGroup.deleteMany({ where: { id, organizationId } });
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "members" });
        }
    }
}

/** A group that keeps its name may keep an old one, so a group named before this rule still saves. */
async function requireAllowedName(transaction: Prisma.TransactionClient, organizationId: string, item: RoleEditModel) {
    const current = item.id ? await requireCustomGroup(transaction, organizationId, item.id) : undefined;
    const name = item.name.trim();
    if (current?.name !== name && RESERVED_GROUP_NAMES.has(name.toLowerCase())) {
        throw new ServiceException(`The name ${name} is taken. Choose another.`);
    }
}

/** The built-in Member group is neither edited nor deleted, so "Member" always means what it says. */
async function requireCustomGroup(transaction: Prisma.TransactionClient, organizationId: string, id: string) {
    const group = await transaction.userGroup.findFirst({ where: { id, organizationId }, select: { name: true } });
    if (group?.name === memberGroupName) throw new ServiceException("The Member group is built in.");
    return group;
}

const userGroupService = new UserGroupService();
export default userGroupService;
