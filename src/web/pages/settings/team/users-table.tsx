import {
    IconChevronDown as ChevronDown,
    IconPencil as EditIcon,
    IconPlus as Plus,
    IconTrash as Trash2,
    IconTrash as TrashIcon,
    IconUserPlus as UserPlus,
} from "@tabler/icons-react";
import React from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamMember } from "@/shared/contracts/app/team";
import { memberRemovalRefusal } from "@/shared/utils/organization-member.utils";
import { SimpleDataTable } from "@/web/components/custom/simple-data-table";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { accessLabel, accessOptions, currentAccess } from "./access.utils";
import UserEditOverlay from "./user-edit-overlay";
import UsersBulkRoleAssignment from "./users-table-bulk-role-assignment";

export default function UsersTable({
    users,
    userGroups,
    session,
}: {
    users: TeamMember[];
    userGroups: TeamGroup[];
    /** The signed-in person, who is never offered changes to their own access. */
    session: { email: string };
}) {
    const { formatDate, formatDateTime } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const [selectedUsers, setSelectedUsers] = React.useState<TeamMember[]>([]);
    const [isRoleDialogOpen, setIsRoleDialogOpen] = React.useState(false);
    const remove = useApiMutation(appContracts.removeMember, { problems: "caller" });
    const removeOne = (user: TeamMember) => remove.mutateAsync({ params: { memberId: user.memberId } });

    const removeMember = async (user: TeamMember) => {
        const confirm = await openDialog({
            title: `Remove ${user.email}?`,
            description: "They lose access to this Organization.",
            okButton: "Remove",
            destructive: true,
        });
        if (confirm) await Toast.fromMutation(() => removeOne(user), "Member removed", "Removing member…");
    };

    const removeSelected = async () => {
        const removable = selectedUsers.filter((user) => !memberRemovalRefusal(user, session));
        if (removable.length === 0) {
            const self = selectedUsers.some((user) => user.email === session.email);
            toast.error(self ? "You can't remove yourself." : "Admins can't be removed here.");
            return;
        }
        const count = membersLabel(removable.length);
        const confirm = await openDialog({
            title: `Remove ${count}?`,
            description: "They lose access to this Organization.",
            okButton: "Remove",
            destructive: true,
        });
        if (!confirm) return;
        let removed = 0;
        for (const user of removable) {
            try {
                // react-doctor-disable-next-line react-doctor/async-await-in-loop -- removal stops at the first member that fails, so the rest stay selected.
                await removeOne(user);
                removed++;
            } catch (error) {
                toast.error(presentFailure(error).summary);
                break;
            }
        }
        if (removed > 0) toast.success(`${membersLabel(removed)} removed`);
    };

    return (
        <div>
            <SimpleDataTable
                toolbar={
                    <>
                        {selectedUsers.length > 0 && (
                            <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                    <Button variant="outline" size="sm">
                                        Actions <ChevronDown />
                                    </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                    <DropdownMenuItem onClick={() => setIsRoleDialogOpen(true)}>
                                        <UserPlus /> Change access
                                    </DropdownMenuItem>
                                    <DropdownMenuItem tone="destructive" onClick={Actions.handler(removeSelected)}>
                                        <Trash2 /> Remove
                                    </DropdownMenuItem>
                                </DropdownMenuContent>
                            </DropdownMenu>
                        )}
                        <UserEditOverlay userGroups={userGroups}>
                            <Button size="sm">
                                <Plus /> Invite member
                            </Button>
                        </UserEditOverlay>
                    </>
                }
                columns={[
                    ["id", "ID", false],
                    [
                        "name",
                        "Name",
                        true,
                        // Accounts start with their email as the name, which is no name at all.
                        (item) =>
                            item.name && item.name !== item.email ? (
                                item.name
                            ) : (
                                <span className="text-muted-foreground">—</span>
                            ),
                    ],
                    ["email", "Email", true],
                    ["access", "Access", true, (item) => <StatusBadge>{accessLabel(item)}</StatusBadge>],
                    [
                        "createdAt",
                        "Joined",
                        true,
                        (item) => <span className="text-muted-foreground">{formatDate(item.createdAt)}</span>,
                    ],
                    [
                        "updatedAt",
                        "Updated",
                        false,
                        (item) => <span className="text-muted-foreground">{formatDateTime(item.updatedAt)}</span>,
                    ],
                ]}
                data={users}
                showSelectCheckbox={true}
                onRowSelectionUpdate={setSelectedUsers}
                columnFilters={accessOptions(userGroups).map(([access, label]) => ({
                    accessorKey: "access",
                    filterLabel: label,
                    filterFunction: (item: TeamMember) => currentAccess(item) === access,
                }))}
                actionCol={(item) => (
                    <div className="flex justify-end">
                        {session.email !== item.email && (
                            <>
                                {item.organizationRole !== "owner" && (
                                    <UserEditOverlay user={item} userGroups={userGroups}>
                                        <Button variant="ghost" size="sm" aria-label={`Edit ${item.email}`}>
                                            <EditIcon />
                                        </Button>
                                    </UserEditOverlay>
                                )}
                                {!memberRemovalRefusal(item, session) && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        className="text-danger hover:text-danger"
                                        onClick={Actions.handler(() => removeMember(item))}
                                        aria-label={`Remove ${item.email}`}
                                    >
                                        <TrashIcon />
                                    </Button>
                                )}
                            </>
                        )}
                    </div>
                )}
            />

            <UsersBulkRoleAssignment
                isOpen={isRoleDialogOpen}
                onOpenChange={setIsRoleDialogOpen}
                selectedUsers={selectedUsers}
                userGroups={userGroups}
            />
        </div>
    );
}

function membersLabel(count: number) {
    return `${count} ${count === 1 ? "member" : "members"}`;
}
