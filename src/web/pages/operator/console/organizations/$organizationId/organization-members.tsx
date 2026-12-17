import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Avatar } from "@/web/components/ui/avatar";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { RowMenu, Tip, When } from "../../../console-ui";
import { useOrganizationStatusChange } from "../../../operator-tables";
import { useAuditReason } from "../../../use-audit-reason";
import { useOperatorChange } from "../../../use-operator-change";

type OrganizationMember = OutputOf<typeof appContracts.getOperatorOrganization>["members"][number];

export function OrganizationStateAction({
    organization,
}: {
    organization: { id: string; name: string; platformStatus: string };
}) {
    const changeStatus = useOrganizationStatusChange();
    const suspended = organization.platformStatus === "SUSPENDED";
    return (
        <button
            type="button"
            className={cn("btn", !suspended && "btn-danger")}
            onClick={Actions.handler(() => changeStatus(organization))}
        >
            {suspended ? "Resume Organization" : "Suspend Organization"}
        </button>
    );
}

const MEMBER_ROLES = ["owner", "admin", "member"] as const;

export function OrganizationMembers({ data, canManage }: { data: OrganizationMember[]; canManage: boolean }) {
    const auditReason = useAuditReason();
    const setRole = useOperatorChange(appContracts.setOrganizationMemberRole);
    const removeMember = useOperatorChange(appContracts.removeOrganizationMember);

    const changeRole = async (member: OrganizationMember, role: (typeof MEMBER_ROLES)[number]) => {
        const reason = await auditReason(
            {
                title: `Make ${member.user.email} ${role === "member" ? "a" : "an"} ${role}?`,
                description: "Their sessions in this Organization are signed out.",
                okButton: `Make ${role}`,
                destructive: member.role === "owner",
            },
            { action: "setOrganizationMemberRole", target: member.id },
        );
        if (!reason) return;
        await setRole({ params: { memberId: member.id }, body: { role, reason } }, "Role changed", "Changing role…");
    };

    const remove = async (member: OrganizationMember) => {
        const reason = await auditReason(
            {
                title: `Remove ${member.user.email}?`,
                description:
                    "They leave this Organization; their sessions, API keys and pending integrations here end.",
                okButton: "Remove member",
                destructive: true,
            },
            { action: "removeOrganizationMember", target: member.id },
        );
        if (!reason) return;
        await removeMember({ params: { memberId: member.id }, body: { reason } }, "Member removed", "Removing…");
    };

    if (!data.length) return <EmptyState size="sm" icon={ProductIcon.team} title="No members" />;
    const members = [...data].sort(
        (a, b) =>
            MEMBER_ROLES.indexOf(a.role as (typeof MEMBER_ROLES)[number]) -
                MEMBER_ROLES.indexOf(b.role as (typeof MEMBER_ROLES)[number]) ||
            new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
    return (
        <div className="list-group">
            {members.map((member) => {
                const { user } = member;
                const named = Boolean(user.name) && user.name !== user.email;
                return (
                    <div key={member.id} className="op-person">
                        <Avatar name={named ? user.name : user.email} />
                        <div className="stack-2">
                            <Link href={`/operator/users/${user.id}`}>{named ? user.name : user.email}</Link>
                            <span>
                                {named && `${user.email} · `}
                                {user.sessions} active {user.sessions === 1 ? "session" : "sessions"}
                            </span>
                        </div>
                        <span className="op-role">
                            <span className={cn("chip", member.role === "owner" && "chip-accent")}>
                                {enumLabel(member.role)}
                            </span>
                        </span>
                        <Tip tip="Joined">
                            <span className="op-when">
                                <When at={member.createdAt} />
                            </span>
                        </Tip>
                        {canManage && (
                            <span className="op-row-menu">
                                <RowMenu label={`Manage ${user.email}`}>
                                    {MEMBER_ROLES.filter((role) => role !== member.role).map((role) => (
                                        <DropdownMenuItem
                                            key={role}
                                            onClick={Actions.handler(() => changeRole(member, role))}
                                        >
                                            Make {role}
                                        </DropdownMenuItem>
                                    ))}
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                        tone="destructive"
                                        onClick={Actions.handler(() => remove(member))}
                                    >
                                        Remove from Organization
                                    </DropdownMenuItem>
                                </RowMenu>
                            </span>
                        )}
                    </div>
                );
            })}
        </div>
    );
}
