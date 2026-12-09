import { zodResolver } from "@hookform/resolvers/zod";
import type { AppVolume } from "@prisma/client";
import { useEffect, useState } from "react";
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
        defaultValues: getStorageDefaults(volume, app.replicas),
    });

    const [state, formAction] = useVolumeSaveAction(app.id, volume?.id);

    useFormActionResult<typeof appVolumeEditZodModel>(state, form, () => {
        form.reset();
        toast.success("Volume saved", {
            description: "Deploy the App to apply it.",
            action: deployNowAction(app.id),
        });
        setIsOpen(false);
    });

    useEffect(() => {
        form.reset(getStorageDefaults(volume, app.replicas));
    }, [volume, form, app.replicas]);

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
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

function getStorageDefaults(volume: AppVolume | undefined, replicas: number): z.input<typeof appVolumeEditZodModel> {
    return {
        containerMountPath: volume?.containerMountPath ?? "",
        size: volume?.size ?? "",
        sharedAccess: volume?.sharedAccess ?? replicas > 1,
        shareWithOtherApps: volume?.shareWithOtherApps ?? false,
        readOnly: volume?.readOnly ?? false,
        sharedVolumeId: volume?.sharedVolumeId ?? undefined,
    };
}
