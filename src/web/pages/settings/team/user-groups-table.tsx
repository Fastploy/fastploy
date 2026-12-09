import { IconPencil as EditIcon, IconPlus as Plus, IconTrash as TrashIcon } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamProject } from "@/shared/contracts/app/team";
import { memberGroupName } from "@/shared/model/role-extended.model";
import { SimpleDataTable } from "@/web/components/custom/simple-data-table";
import { Button } from "@/web/components/ui/button";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import RoleEditOverlay from "./user-group-edit-overlay";

export default function UserGroupsTable({
    userGroups,
    projects,
}: {
    userGroups: TeamGroup[];
    projects: TeamProject[];
}) {
    const { formatDateTime } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const deleteGroup = useApiMutation(appContracts.deleteGroup, { problems: "caller" });

    const asyncDeleteItem = async (group: { id: string; name: string }) => {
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

    return (
        <SimpleDataTable
            toolbar={
                <RoleEditOverlay projects={projects}>
                    <Button size="sm">
                        <Plus /> Create group
                    </Button>
                </RoleEditOverlay>
            }
            columns={[
                ["id", "ID", false],
                ["name", "Name", true],
                ["roleProjectPermissions", "Projects", true, projectsLabel],
                ["createdAt", "Created", true, (item) => formatDateTime(item.createdAt)],
                ["updatedAt", "Updated", false, (item) => formatDateTime(item.updatedAt)],
            ]}
            data={userGroups}
            actionCol={(item) => (
                <>
                    <div className="flex">
                        {item.name !== memberGroupName && (
                            <>
                                <div className="flex-1"></div>
                                <RoleEditOverlay projects={projects} userGroup={item}>
                                    <Button variant="ghost" size="icon" aria-label={`Edit ${item.name}`}>
                                        <EditIcon />
                                    </Button>
                                </RoleEditOverlay>
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    aria-label={`Delete ${item.name}`}
                                    className="text-danger hover:text-danger"
                                    onClick={Actions.handler(() => asyncDeleteItem(item))}
                                >
                                    <TrashIcon />
                                </Button>
                            </>
                        )}
                    </div>
                </>
            )}
        />
    );
}

/** What a group reaches: the built-in Member group reads and deploys every Project. */
function projectsLabel(group: TeamGroup) {
    if (group.everyProject) return "Every Project: read and deploy";
    const count = group.roleProjectPermissions.length;
    return count === 1 ? "1 Project" : `${count} Projects`;
}
