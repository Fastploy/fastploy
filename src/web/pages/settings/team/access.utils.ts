import { ADMIN_ACCESS, memberGroupName } from "@/shared/model/role-extended.model";

type Group = { id: string; name: string };
type Member = { organizationRole: string; userGroupId: string | null; userGroup: { name: string } | null };

/** What someone may be given in an Organization: Admin, Member, then the custom groups. */
export function accessOptions(groups: Group[]): [string, string][] {
    const member = groups.find(({ name }) => name === memberGroupName);
    const custom = groups.filter(({ name }) => name !== memberGroupName);
    return [
        [ADMIN_ACCESS, "Admin"],
        ...(member ? [[member.id, "Member"] as [string, string]] : []),
        ...custom.map(({ id, name }): [string, string] => [id, name]),
    ];
}

/** The access a new invitation starts with: Member, or nothing chosen yet; never Admin. */
export function defaultAccess(groups: Group[]): string {
    return groups.find(({ name }) => name === memberGroupName)?.id ?? "";
}

/** A member's current access, as the access select reads it. */
export function currentAccess(member: Member): string {
    return member.organizationRole === "member" ? (member.userGroupId ?? "") : ADMIN_ACCESS;
}

/** How the Team page names a member's access. */
export function accessLabel(member: Member): string {
    if (member.organizationRole === "owner") return "Owner";
    if (member.organizationRole === "admin") return "Admin";
    return member.userGroup?.name ?? "No group";
}

/** What the chosen access allows, under the access select. */
export function accessDescription(access: string, groups: Group[]): string {
    if (access === ADMIN_ACCESS) return "Can do everything, including Compute, Domains, Integrations and the Team.";
    const group = groups.find(({ id }) => id === access);
    if (group?.name === memberGroupName)
        return "Changes and deploys the Apps of every Project. Can't add or delete Apps, apply fastploy.yaml, open Backups, or change Compute, Domains, Integrations or the Team.";
    return group ? `Has the permissions of the ${group.name} group.` : "Choose their access.";
}
