import type { TeamInvitation } from "@/shared/contracts/app/team";
import { ADMIN_ACCESS } from "@/shared/model/role-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { isEmailDeliveryEnabled } from "../config/platform-config";
import { auth } from "./better-auth";
import { organizationInvitationUrl } from "./invitation-link.utils";
import userGroupService from "./user-group.service";

type InvitedRole = "admin" | "member";

async function requireGroupId(organizationId: string, userGroupId: string) {
    const group = await dataAccess.client.userGroup.findFirst({
        where: { id: userGroupId, organizationId },
        select: { id: true },
    });
    if (!group) throw new ServiceException("That group no longer exists.");
    return group.id;
}

async function invitedAccess(organizationId: string, access: string) {
    if (access === ADMIN_ACCESS) return { role: "admin" as InvitedRole };
    return { role: "member" as InvitedRole, userGroupId: await requireGroupId(organizationId, access) };
}

function isExpired(expiresAt: Date | null) {
    return !expiresAt || expiresAt <= new Date();
}

/** Better Auth checks that the person in `headers` may invite. */
class OrganizationInvitationService {
    async invite(organizationId: string, email: string, access: string, headers: Headers) {
        const body = { email, organizationId, ...(await invitedAccess(organizationId, access)) };
        await auth.api.createInvitation({ headers, body });
    }

    async resend(organizationId: string, invitationId: string, headers: Headers) {
        const invitation = await this.requirePending(organizationId, invitationId);
        const expired = isExpired(invitation.expiresAt);
        // A member invited to a group that is gone, or to none, is invited to the Member group again.
        const access =
            invitation.role === "admin"
                ? ADMIN_ACCESS
                : await userGroupService.invitedGroupId(organizationId, invitation.userGroupId);
        const body = { email: invitation.email, organizationId, ...(await invitedAccess(organizationId, access)) };
        if (expired) await auth.api.cancelInvitation({ headers, body: { invitationId } });
        await auth.api.createInvitation({ headers, body: { ...body, resend: !expired } });
    }

    async revoke(organizationId: string, invitationId: string, headers: Headers) {
        await this.requirePending(organizationId, invitationId);
        await auth.api.cancelInvitation({ headers, body: { invitationId } });
    }

    async listForTeam(organizationId: string): Promise<TeamInvitation[]> {
        const [invitations, groups] = await Promise.all([
            dataAccess.client.invitation.findMany({
                where: { organizationId, status: "pending" },
                select: { id: true, email: true, role: true, userGroupId: true, expiresAt: true },
                orderBy: { createdAt: "desc" },
            }),
            dataAccess.client.userGroup.findMany({ where: { organizationId }, select: { id: true, name: true } }),
        ]);
        const groupNames = new Map(groups.map(({ id, name }) => [id, name]));
        const showLinks = !isEmailDeliveryEnabled() && process.env.NODE_ENV !== "production";
        return invitations.map((invitation) => {
            const expired = isExpired(invitation.expiresAt);
            const group = invitation.userGroupId ? groupNames.get(invitation.userGroupId) : undefined;
            return {
                id: invitation.id,
                email: invitation.email,
                access: invitation.role === "admin" ? "Admin" : (group ?? "No group"),
                expiresAt: (invitation.expiresAt ?? new Date(0)).toISOString(),
                expired,
                ...(showLinks && !expired ? { link: organizationInvitationUrl(invitation.id) } : {}),
            };
        });
    }

    private async requirePending(organizationId: string, invitationId: string) {
        const invitation = await dataAccess.client.invitation.findFirst({
            where: { id: invitationId, organizationId, status: "pending" },
        });
        if (!invitation) throw new ServiceException("Invitation not found.");
        return invitation;
    }
}

const organizationInvitationService = new OrganizationInvitationService();
export default organizationInvitationService;
