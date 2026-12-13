import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { appVolumeEditZodModel } from "@/shared/model/volume-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import CheckboxFormField from "@/web/components/custom/checkbox-form-field";
import EmptyState from "@/web/components/custom/empty-state";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { formatMegabytes } from "@/web/components/custom/resource-inputs.utils";
import SelectFormField from "@/web/components/custom/select-form-field";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { deployNowAction } from "../deploy-now";
import { unusedMountPath } from "./storage-defaults.utils";
import { useVolumeSaveAction } from "./use-volume-save-action";

/** The Volumes the App may attach, read when the dialog opens; one this App already attached is not offered again. */
function useShareableVolumes(app: AppExtendedModel, isOpen: boolean) {
    const shareable = useApiQuery(appContracts.getShareableVolumes, { params: { appId: app.id } }, { enabled: isOpen });
    const shareableVolumes = useMemo(() => {
        const attached = new Set(app.appVolumes.map((volume) => volume.sharedVolumeId));
        return (shareable.data ?? []).filter((volume) => !attached.has(volume.id));
    }, [shareable.data, app.appVolumes]);
    useEffect(() => {
        if (shareable.isError) toast.error("Couldn't load attachable Volumes. Close and reopen to retry.");
    }, [shareable.isError]);
    return { isLoadingVolumes: isOpen && shareable.isPending, shareableVolumes };
}

export default function SharedStorageEditDialog({
    children,
    app,
}: {
    children: React.ReactNode;
    app: AppExtendedModel;
}) {
    const [isOpen, setIsOpen] = useState<boolean>(false);
    const form = useForm<z.input<typeof appVolumeEditZodModel>, unknown, z.output<typeof appVolumeEditZodModel>>({
        resolver: zodResolver(appVolumeEditZodModel),
        defaultValues: {
            containerMountPath: "",
            readOnly: false,
            size: 0,
            sharedAccess: true,
            sharedVolumeId: undefined,
        },
    });

    const [state, formAction] = useVolumeSaveAction(app.id);

    const { isLoadingVolumes, shareableVolumes } = useShareableVolumes(app, isOpen);

    // The mounted volume keeps the size of the volume it shares, and its Server. It mounts where the other App mounts
    // it, unless the person typed another path.
    const watchedSharedVolumeId = form.watch("sharedVolumeId");
    useEffect(() => {
        const selectedVolume = shareableVolumes.find((v) => v.id === watchedSharedVolumeId);
        if (!selectedVolume) return;
        form.setValue("size", selectedVolume.size);
        if (!form.getFieldState("containerMountPath").isDirty)
            form.setValue("containerMountPath", unusedMountPath(selectedVolume.containerMountPath, app.appVolumes));
    }, [watchedSharedVolumeId, shareableVolumes, form, app.appVolumes]);

    useFormActionResult<typeof appVolumeEditZodModel>(state, form, () => {
        form.reset();
        toast.success("Volume attached", {
            description: "Deploy the App to apply it.",
            action: deployNowAction(app.id),
        });
        setIsOpen(false);
    });

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            action={formAction}
            className="contents"
            trigger={children}
            title="Attach Volume"
            description="Attach a Volume from another App in this Environment."
        >
            <DialogBody className="space-y-4">
                {isLoadingVolumes ? (
                    <p role="status" className="text-copy-13 text-muted-foreground">
                        Loading Volumes…
                    </p>
                ) : shareableVolumes.length === 0 ? (
                    <EmptyState size="sm" title="No attachable Volumes" />
                ) : (
                    <>
                        <SelectFormField
                            form={form}
                            name="sharedVolumeId"
                            label="Volume"
                            values={shareableVolumes.map((v) => [
                                v.id,
                                `${v.app.name} · ${v.containerMountPath} (${formatMegabytes(v.size)})`,
                            ])}
                            placeholder="Select a Volume"
                        />

                        <InputFormField
                            control={form.control}
                            name="containerMountPath"
                            label={<>Mount path</>}
                            inputProps={{ placeholder: "/shared" }}
                        />

                        <CheckboxFormField form={form} name="readOnly" label="Mount read-only" />
                        {watchedSharedVolumeId && (
                            <p className="text-copy-13 text-muted-foreground">
                                <span className="tabular-nums">{formatMegabytes(Number(form.watch("size")))}</span>,
                                from the original Volume. This App runs on the Server that holds it.
                            </p>
                        )}
                    </>
                )}

                {state.message && <p className="text-danger text-sm">{state.message}</p>}
            </DialogBody>
            <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setIsOpen(false)}>
                    Cancel
                </Button>
                {shareableVolumes.length > 0 && <SubmitButton>Attach Volume</SubmitButton>}
            </DialogFooter>
        </ActionFormDialog>
    );
}
