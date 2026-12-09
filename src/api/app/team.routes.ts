import { bind } from "@/api/bind";
import organizationInvitationService from "@/server/auth/organization-invitation.service";
import userService from "@/server/auth/user.service";
import userGroupService from "@/server/auth/user-group.service";
import projectService from "@/server/projects/project.service";
import { teamContracts } from "@/shared/contracts/app/team";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { memberRemovalRefusal } from "@/shared/utils/organization-member.utils";

export const teamRoutes = [
    bind(teamContracts.getTeam, async ({ identity: { session } }) => {
        const [members, groups, invitations, projects] = await Promise.all([
            userService.getAllUsers(session.organizationId),
            userGroupService.getAll(session.organizationId),
            organizationInvitationService.listForTeam(session.organizationId),
            projectService.getAll(session.organizationId),
        ]);
        return { members, groups, invitations, projects };
    }),
    bind(teamContracts.saveMember, async ({ identity: { session }, body, request }) => {
        if (body.email === session.email)
            throw new ServiceException("Change your own details in Account and security.");
        if (body.id) await userGroupService.setMemberAccess(session.organizationId, body.id, body.access);
        else
            await organizationInvitationService.invite(
                session.organizationId,
                body.email,
                body.access,
                request.headers,
            );
        return undefined;
    }),
    bind(teamContracts.setMembersAccess, async ({ identity: { session }, body }) => {
        const selected = new Set(body.userIds);
        const members = (await userService.getAllUsers(session.organizationId)).filter(({ id }) => selected.has(id));
        if (members.some((member) => member.organizationRole === "owner"))
            throw new ServiceException("Owners keep full access. Leave them out.");
        await mapConcurrent(members, 4, (member) =>
            userGroupService.setMemberAccess(session.organizationId, member.id, body.access),
        );
        return undefined;
    }),
    bind(teamContracts.removeMember, async ({ identity: { session }, resolved: { row } }) => {
        const member = await userService.getUserById(session.organizationId, row.userId);
        const refusal = memberRemovalRefusal(member, session);
        if (refusal) throw new ServiceException(refusal);
        await userService.removeMember(session.organizationId, row.userId);
        return undefined;
    }),
    bind(teamContracts.saveGroup, async ({ identity: { session }, body }) => {
        await userGroupService.saveWithPermissions(session.organizationId, body);
        return undefined;
    }),
    bind(teamContracts.deleteGroup, async ({ identity: { session }, params }) => {
        await userGroupService.deleteById(session.organizationId, params.groupId);
        return undefined;
    }),
    bind(teamContracts.revokeInvitation, async ({ identity: { session }, params, request }) => {
        await organizationInvitationService.revoke(session.organizationId, params.invitationId, request.headers);
        return undefined;
    }),
    bind(teamContracts.resendInvitation, async ({ identity: { session }, params, request }) => {
        await organizationInvitationService.resend(session.organizationId, params.invitationId, request.headers);
        return undefined;
    }),
];
