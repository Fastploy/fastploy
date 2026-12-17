import {
    IconAdjustmentsFilled as EditIcon,
    IconTrashFilled as TrashIcon,
    IconUserFilled as UserIcon,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamMember, TeamProject } from "@/shared/contracts/app/team";
import { memberGroupName } from "@/shared/model/role-extended.model";
import { useShowAll } from "@/web/components/custom/list-limit";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Avatar } from "@/web/components/ui/avatar";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/web/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { IntegrationMenu } from "../integrations/integration-card";
import RoleEditOverlay from "./user-group-edit-overlay";

/**
 * The groups, a page at a time: who is in each and what they reach; a custom group can be edited, and deleted once
 * empty.
 */
export default function UserGroupsTable({
    userGroups,
    projects,
    members = [],
}: {
    userGroups: TeamGroup[];
    projects: TeamProject[];
    /** The members, to show who is in each group. */
    members?: TeamMember[];
}) {
    const paged = useShowAll(userGroups, { limit: 5, noun: "groups" });
    return (
        <div>
            <div className="list-group">
                {paged.items.map((group) => (
                    <GroupRow
                        key={group.id}
                        group={group}
                        projects={projects}
                        members={members.filter(
                            (member) => member.organizationRole === "member" && member.userGroupId === group.id,
                        )}
                    />
                ))}
                {paged.more}
            </div>
        </div>
    );
}

function GroupRow({ group, projects, members }: { group: TeamGroup; projects: TeamProject[]; members: TeamMember[] }) {
    const [editing, setEditing] = useState(false);
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const deleteGroup = useApiMutation(appContracts.deleteGroup, { problems: "caller" });
    const builtIn = group.name === memberGroupName;
    const Icon = builtIn ? UserIcon : ProductIcon.team;

    const remove = async () => {
        const confirm = await openDialog({
            title: `Delete ${group.name}?`,
            description: "Only a group nobody is in can be deleted.",
            okButton: "Delete group",
            destructive: true,
        });
        if (confirm)
            await Toast.fromMutation(
                () => deleteGroup.mutateAsync({ params: { groupId: group.id } }),
                "Group deleted",
                "Deleting group…",
            );
    };
    const reach = [
        builtIn ? undefined : membersLabel(members.length),
        projectsLabel(group),
        group.canAccessBackups ? "Can access Backups" : undefined,
    ]
        .filter(Boolean)
        .join(" · ");

    return (
        <div className="row st-group-row" data-group>
            <span className="mark" aria-hidden="true">
                <Icon />
            </span>
            <div className="stack-2 grow">
                <span>
                    {group.name}
                    {builtIn && <span className="st-you">Built in</span>}
                </span>
                <span className="truncate" title={reach}>
                    {reach}
                </span>
            </div>
            <Faces members={members} />
            <div className="row-actions">
                {builtIn ? (
                    <span className="icon-btn st-ghost-slot" aria-hidden="true" />
                ) : (
                    <IntegrationMenu label={group.name}>
                        <DropdownMenuItem onSelect={() => setEditing(true)}>
                            <EditIcon /> Edit group
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem tone="destructive" onSelect={() => void remove()}>
                            <TrashIcon /> Delete group
                        </DropdownMenuItem>
                    </IntegrationMenu>
                )}
            </div>
            {!builtIn && (
                <RoleEditOverlay projects={projects} userGroup={group} open={editing} onOpenChange={setEditing} />
            )}
        </div>
    );
}

/** Up to three of the group's members, then how many more, each named on hover. */
function Faces({ members }: { members: TeamMember[] }) {
    if (members.length === 0) return <span className="st-nobody text-copy-12 text-ink-3">Nobody yet</span>;
    const shown = members.slice(0, 3);
    const rest = members.slice(3);
    const nameOf = (member: TeamMember) => (member.name && member.name !== member.email ? member.name : member.email);
    return (
        <span className="st-avatars">
            {shown.map((member) => (
                <Tooltip key={member.id}>
                    <TooltipTrigger asChild>
                        <button
                            type="button"
                            aria-label={nameOf(member)}
                            className="inline-flex rounded-full focus-visible:focus-ring"
                        >
                            <Avatar name={nameOf(member)} size="sm" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent>{nameOf(member)}</TooltipContent>
                </Tooltip>
            ))}
            {rest.length > 0 && (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button
                            type="button"
                            aria-label={`${rest.length} more: ${rest.map(nameOf).join(", ")}`}
                            className="st-more focus-visible:focus-ring"
                        >
                            +{rest.length}
                        </button>
                    </TooltipTrigger>
                    <TooltipContent>{rest.map(nameOf).join(", ")}</TooltipContent>
                </Tooltip>
            )}
        </span>
    );
}

function membersLabel(count: number) {
    return `${count} ${count === 1 ? "member" : "members"}`;
}

/** What a group reaches: the built-in Member group reads and deploys every Project. */
function projectsLabel(group: TeamGroup) {
    if (group.everyProject) return "Every Project: read and deploy";
    const count = group.roleProjectPermissions.length;
    return count === 1 ? "1 Project" : `${count} Projects`;
}
