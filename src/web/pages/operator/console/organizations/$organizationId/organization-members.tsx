import { IconDots as MoreHorizontal } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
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
        <Button
            variant={suspended ? "outline" : "destructive"}
            onClick={Actions.handler(() => changeStatus(organization))}
        >
            {suspended ? "Resume Organization" : "Suspend Organization"}
        </Button>
    );
}

const MEMBER_ROLES = ["owner", "admin", "member"] as const;

export function OrganizationMembers({ data, canManage }: { data: OrganizationMember[]; canManage: boolean }) {
    const { formatDate } = useDateFormat();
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

    if (!data.length) return <EmptyState size="sm" title="No members" />;
    return (
        <ListRowGroup>
            {data.map((member) => {
                const { user } = member;
                const named = Boolean(user.name) && user.name !== user.email;
                return (
                    <ListRow key={member.id} interactive className="relative">
                        <div className="min-w-0 flex-1">
                            <Link
                                href={`/operator/users/${user.id}`}
                                className={cn("block truncate text-label-14", LIST_ROW_LINK)}
                            >
                                {named ? user.name : user.email}
                            </Link>
                            <p className="truncate text-copy-13 text-muted-foreground">
                                {named && `${user.email} · `}
                                {user.sessions} active {user.sessions === 1 ? "session" : "sessions"}
                            </p>
                        </div>
                        <StatusBadge tone={member.role === "owner" ? "info" : "neutral"} className="shrink-0">
                            {enumLabel(member.role)}
                        </StatusBadge>
                        <span
                            className="w-24 shrink-0 text-right font-mono text-copy-13 tabular-nums text-muted-foreground max-md:hidden"
                            title="Joined"
                        >
                            {formatDate(member.createdAt)}
                        </span>
                        {canManage && (
                            <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        className="relative z-raised shrink-0"
                                        aria-label={`Manage ${user.email}`}
                                    >
                                        <MoreHorizontal />
                                    </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                    {MEMBER_ROLES.filter((role) => role !== member.role).map((role) => (
                                        <DropdownMenuItem
                                            key={role}
                                            onClick={Actions.handler(() => changeRole(member, role))}
                                        >
                                            Make {role}
                                        </DropdownMenuItem>
                                    ))}
                                    <DropdownMenuItem
                                        tone="destructive"
                                        onClick={Actions.handler(() => remove(member))}
                                    >
                                        Remove from Organization
                                    </DropdownMenuItem>
                                </DropdownMenuContent>
                            </DropdownMenu>
                        )}
                    </ListRow>
                );
            })}
        </ListRowGroup>
    );
}
