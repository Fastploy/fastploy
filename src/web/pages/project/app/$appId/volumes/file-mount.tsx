import type { AppFileMount } from "@prisma/client";
import {
    IconPencilFilled as EditIcon,
    IconCirclePlusFilled as Plus,
    IconTrashFilled as TrashIcon,
} from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import FileMountEditDialog from "./file-mount-edit-dialog";

/** `fileMounts` carries the contents and comes only to people who can change the App; others see paths. */
export default function FileMount({ app, fileMounts }: { app: AppExtendedModel; fileMounts?: AppFileMount[] }) {
    const readonly = !fileMounts;
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const remove = useApiMutation(appContracts.deleteFileMount, { problems: "caller" });

    const asyncDeleteFileMount = async (fileMount: AppFileMount) => {
        const confirm = await openDialog({
            title: `Delete ${fileMount.containerMountPath}?`,
            description: "The file is removed on the next deploy.",
            okButton: "Delete file mount",
            destructive: true,
        });
        if (confirm)
            await Toast.fromMutation(
                () => remove.mutateAsync({ params: { appId: app.id }, query: { fileMountId: fileMount.id } }),
                "File mount deleted",
            );
    };

    return (
        <CollectionCard
            title="File mounts"
            description={null}
            empty="No file mounts."
            count={app.appFileMounts.length}
            action={
                !readonly && (
                    <FileMountEditDialog app={app}>
                        <Button variant="outline" size="sm">
                            <Plus /> Add file mount
                        </Button>
                    </FileMountEditDialog>
                )
            }
        >
            <ListRowGroup role="list">
                {app.appFileMounts.map((fileMount) => {
                    const editable = fileMounts?.find(({ id }) => id === fileMount.id);
                    return (
                        <ListRow key={fileMount.containerMountPath} role="listitem">
                            <span className="min-w-0 flex-1 truncate font-mono text-copy-13">
                                {fileMount.containerMountPath}
                            </span>
                            {editable && (
                                <div className="flex shrink-0 items-center gap-1">
                                    <FileMountEditDialog app={app} fileMount={editable}>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            aria-label={`Edit ${fileMount.containerMountPath}`}
                                        >
                                            <EditIcon />
                                        </Button>
                                    </FileMountEditDialog>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        aria-label={`Delete ${fileMount.containerMountPath}`}
                                        onClick={() => void asyncDeleteFileMount(editable)}
                                    >
                                        <TrashIcon />
                                    </Button>
                                </div>
                            )}
                        </ListRow>
                    );
                })}
            </ListRowGroup>
        </CollectionCard>
    );
}
