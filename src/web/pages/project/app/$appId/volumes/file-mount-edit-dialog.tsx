import { zodResolver } from "@hookform/resolvers/zod";
import type { AppFileMount } from "@prisma/client";
import { useActionState, useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { type FileMountEditModel, fileMountEditZodModel } from "@/shared/model/file-mount-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { DialogBody } from "@/web/components/ui/dialog";
import { FormControl } from "@/web/components/ui/form";
import { Textarea } from "@/web/components/ui/textarea";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { initialFormState } from "@/web/lib/utils/form.utils";
import { deployNowAction } from "../deploy-now";

export default function FileMountEditDialog({
    children,
    fileMount,
    app,
}: {
    children: React.ReactNode;
    fileMount?: AppFileMount;
    app: AppExtendedModel;
}) {
    const [isOpen, setIsOpen] = useState<boolean>(false);

    const form = useForm<FileMountEditModel>({
        resolver: zodResolver(fileMountEditZodModel),
        defaultValues: {
            ...fileMount,
        },
    });

    const save = useApiMutation(appContracts.saveFileMount, { problems: "caller" });
    const [state, formAction] = useActionState(
        saveThrough({
            mutateAsync: (payload: FileMountEditModel) =>
                save.mutateAsync({ params: { appId: app.id }, body: { ...payload, id: fileMount?.id } }),
        }),
        initialFormState,
    );

    useFormActionResult<typeof fileMountEditZodModel>(state, form, () => {
        form.reset();
        toast.success("File mount saved", {
            description: "Deploy the App to apply it.",
            action: deployNowAction(app.id),
        });
        setIsOpen(false);
    });

    useEffect(() => {
        form.reset(fileMount);
    }, [fileMount, form.reset]);

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            action={formAction}
            className="contents"
            trigger={children}
            title={fileMount ? "Edit file mount" : "Add file mount"}
        >
            <DialogBody className="space-y-4">
                <InputFormField
                    control={form.control}
                    name="containerMountPath"
                    label={<>Mount path</>}
                    inputProps={{ placeholder: "/app/config.json" }}
                />

                <LabeledFormField
                    control={form.control}
                    name="content"
                    label={<>File content</>}
                    render={({ field }) => (
                        <FormControl>
                            <Textarea rows={10} className="font-mono" {...field} />
                        </FormControl>
                    )}
                />

                {state.message && <p className="text-danger text-sm">{state.message}</p>}
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} />
        </ActionFormDialog>
    );
}
