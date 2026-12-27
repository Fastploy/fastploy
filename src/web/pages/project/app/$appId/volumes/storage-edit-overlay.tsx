import { zodResolver } from "@hookform/resolvers/zod";
import type { AppVolume } from "@prisma/client";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { appVolumeEditZodModel } from "@/shared/model/volume-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { DialogBody } from "@/web/components/ui/dialog";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { deployNowAction } from "../deploy-now";
import { getStorageDefaults } from "./storage-defaults.utils";
import { StoragePolicyFields, StorageSizeFields } from "./storage-fields";
import { useVolumeSaveAction } from "./use-volume-save-action";

export default function StorageEditDialog({
    children,
    volume,
    app,
}: {
    children: React.ReactNode;
    volume?: AppVolume;
    app: AppExtendedModel;
}) {
    const [isOpen, setIsOpen] = useState<boolean>(false);
    const form = useForm<z.input<typeof appVolumeEditZodModel>, unknown, z.output<typeof appVolumeEditZodModel>>({
        resolver: zodResolver(appVolumeEditZodModel),
        defaultValues: getStorageDefaults(volume, app.replicas, app.appVolumes),
    });

    const [state, formAction] = useVolumeSaveAction(app.id, volume?.id);

    // The sizes apply when saved; the rest waits for a deploy.
    const changed = Object.keys(form.formState.dirtyFields);
    const appliesNow = Boolean(volume) && changed.every((field) => field === "size" || field === "maxSize");

    useFormActionResult<typeof appVolumeEditZodModel>(state, form, () => {
        form.reset();
        toast.success(
            "Volume saved",
            appliesNow ? undefined : { description: "Deploy the App to apply it.", action: deployNowAction(app.id) },
        );
        setIsOpen(false);
    });

    // Defaults are read as the dialog opens: a refetch of the App while it is open must not undo what was typed.
    const openDialog = (open: boolean) => {
        if (open) form.reset(getStorageDefaults(volume, app.replicas, app.appVolumes));
        setIsOpen(open);
    };

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={openDialog}
            size="sm"
            form={form}
            action={formAction}
            className="contents"
            trigger={children}
            title={volume ? "Edit Volume" : "Add Volume"}
        >
            <DialogBody className="space-y-4">
                <StorageSizeFields form={form} volume={volume} />

                <StoragePolicyFields form={form} volume={volume} />
                {state.message && <p className="text-danger text-sm">{state.message}</p>}
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} />
        </ActionFormDialog>
    );
}
