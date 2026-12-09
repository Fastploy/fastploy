import * as z from "zod";
import { type ActivitySpec, defineContract, type SentInput } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { roleEditZodModel } from "@/shared/model/role-edit.model";
import { userEditZodModel } from "@/shared/model/user-edit.model";

const groupZodModel = z.object({
    id: z.string(),
    name: z.string(),
    canAccessBackups: z.boolean(),
    everyProject: z.boolean(),
    createdAt: z.date(),
    updatedAt: z.date(),
    roleProjectPermissions: z.array(
        z.object({
            projectId: z.string(),
            project: z.object({ apps: z.array(z.object({ id: z.string(), name: z.string() })) }),
            createApps: z.boolean(),
            deleteApps: z.boolean(),
            writeApps: z.boolean(),
            readApps: z.boolean(),
            roleAppPermissions: z.array(z.object({ appId: z.string(), permission: z.string() })),
        }),
    ),
});

const memberZodModel = z.object({
    id: z.string(),
    memberId: z.string(),
    name: z.string(),
    email: z.string(),
    organizationRole: z.string(),
    userGroupId: z.string().nullable(),
    userGroup: z.object({ name: z.string() }).nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

const invitationZodModel = z.object({
    id: z.string(),
    email: z.string(),
    access: z.string(),
    expiresAt: z.string(),
    expired: z.boolean(),
    /** Only in development without email delivery, where no email carries the link. */
    link: z.string().optional(),
});

const projectZodModel = z.object({
    id: z.string(),
    name: z.string(),
    apps: z.array(z.object({ id: z.string(), name: z.string() })),
});

export type TeamMember = z.infer<typeof memberZodModel>;
export type TeamGroup = z.infer<typeof groupZodModel>;
export type TeamInvitation = z.infer<typeof invitationZodModel>;
export type TeamProject = z.infer<typeof projectZodModel>;

const getTeam = defineContract({
    surface: "app",
    method: "GET",
    path: "/team",
    summary:
        "Settings → Team: the members with their access, the groups with their permissions, the pending invitations, and the Projects and Apps a group's permissions name",
    response: z.object({
        members: z.array(memberZodModel),
        groups: z.array(groupZodModel),
        invitations: z.array(invitationZodModel),
        projects: z.array(projectZodModel),
    }),
    access: { kind: "organization", role: "admin" },
});

const admin = { kind: "organization", role: "admin" } as const;
/** Members, groups and invitations all show on the Team page; `/me` names the signed-in person's own access. */
const stale = () => [keys.prefix(getTeam)];
const invitation = z.object({ invitationId: z.string() });

const teamActivity = (
    action: string,
    type: string,
    id: (input: SentInput) => string,
    summary: (input: SentInput) => string,
): ActivitySpec => ({ action, target: (input) => ({ type, id: id(input) }), summary });
const bodyOf = (input: SentInput) => (input.body ?? {}) as Record<string, unknown>;
const accessName = (access: unknown) => (access === "admin" ? "Admin" : "a group");

export const teamContracts = {
    getTeam,
    saveMember: defineContract({
        surface: "app",
        method: "POST",
        path: "/team/members",
        summary: "Invite someone with an access, or change a member's: Admin, or a group",
        body: userEditZodModel,
        response: z.undefined(),
        access: admin,
        invalidates: stale,
        activity: teamActivity(
            "member.save",
            "member",
            (input) => String(bodyOf(input).id ?? bodyOf(input).email),
            (input) =>
                bodyOf(input).id
                    ? `Gave ${String(bodyOf(input).email)} the access of ${accessName(bodyOf(input).access)}`
                    : `Invited ${String(bodyOf(input).email)}`,
        ),
    }),
    setMembersAccess: defineContract({
        surface: "app",
        method: "POST",
        path: "/team/members/access",
        summary: "Give the selected members one access: Admin, or a group",
        body: z.object({ userIds: z.array(z.string()).min(1).max(500), access: z.string().trim().min(1) }),
        response: z.undefined(),
        access: admin,
        invalidates: stale,
        activity: teamActivity(
            "member.access",
            "member",
            (input) => (bodyOf(input).userIds as string[]).join(","),
            (input) =>
                `Gave ${(bodyOf(input).userIds as string[]).length} members the access of ${accessName(bodyOf(input).access)}`,
        ),
    }),
    removeMember: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/team/members/:memberId",
        summary: "Remove a member from the Organization; never oneself, an owner or an admin",
        params: z.object({ memberId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "member", param: "memberId", level: "delete" },
        destructive: true,
        invalidates: stale,
        activity: teamActivity(
            "member.remove",
            "member",
            (input) => input.params?.memberId ?? "",
            () => "Removed a member",
        ),
    }),
    saveGroup: defineContract({
        surface: "app",
        method: "POST",
        path: "/team/groups",
        summary: "Create a group, or change one's name and permissions",
        body: roleEditZodModel,
        response: z.undefined(),
        access: admin,
        invalidates: stale,
        activity: teamActivity(
            "userGroup.save",
            "userGroup",
            (input) => String(bodyOf(input).id ?? bodyOf(input).name),
            (input) => `Saved the group ${String(bodyOf(input).name)}`,
        ),
    }),
    deleteGroup: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/team/groups/:groupId",
        summary: "Delete a group; the built-in Member group stays",
        params: z.object({ groupId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "userGroup", param: "groupId", level: "delete" },
        destructive: true,
        invalidates: stale,
        activity: teamActivity(
            "userGroup.delete",
            "userGroup",
            (input) => input.params?.groupId ?? "",
            () => "Deleted a group",
        ),
    }),
    revokeInvitation: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/team/invitations/:invitationId",
        summary: "Withdraw a pending invitation",
        params: invitation,
        response: z.undefined(),
        access: { kind: "resource", resource: "invitation", param: "invitationId", level: "delete" },
        destructive: true,
        invalidates: stale,
        activity: teamActivity(
            "invitation.revoke",
            "invitation",
            (input) => input.params?.invitationId ?? "",
            () => "Withdrew an invitation",
        ),
    }),
    resendInvitation: defineContract({
        surface: "app",
        method: "POST",
        path: "/team/invitations/:invitationId/resend",
        summary: "Send a pending invitation again, with a new expiry",
        params: invitation,
        response: z.undefined(),
        access: { kind: "resource", resource: "invitation", param: "invitationId", level: "write" },
        invalidates: stale,
        activity: teamActivity(
            "invitation.resend",
            "invitation",
            (input) => input.params?.invitationId ?? "",
            () => "Sent an invitation again",
        ),
    }),
};
