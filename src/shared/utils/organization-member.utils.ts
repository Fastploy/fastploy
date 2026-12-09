import { organizationAdminRoles } from "@/shared/model/role-extended.model";

/** The only source of who is an admin: the Team page's Remove and the server's refusal both ask it. */
export function isOrganizationAdmin(member: { organizationRole: string }) {
    return organizationAdminRoles.includes(member.organizationRole);
}

/** Why the Team page can't remove this member, or undefined when it can: never yourself, never an owner or admin. */
export function memberRemovalRefusal(member: { organizationRole: string; email: string }, actor: { email: string }) {
    if (member.email === actor.email) return "You can't remove yourself.";
    if (isOrganizationAdmin(member)) return "Owners and admins can't be removed here.";
    return undefined;
}
