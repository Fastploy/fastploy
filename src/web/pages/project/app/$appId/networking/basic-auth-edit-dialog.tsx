import { zodResolver } from "@hookform/resolvers/zod";
import { useActionState, useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { basicAuthEditZodModel } from "@/shared/model/basic-auth-edit.model";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { DialogBody } from "@/web/components/ui/dialog";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { initialFormState } from "@/web/lib/utils/form.utils";
import { useFileGuardedSave } from "../managed-by-file";
import { useAppSettingSave } from "../use-app-setting-save";

const basicAuthFormZodModel = basicAuthEditZodModel.omit({ appId: true });

export default function BasicAuthEditDialog({
    children,
    basicAuth,
    app,
}: {
    children: React.ReactNode;
    basicAuth?: AppExtendedModel["appBasicAuths"][number];
    app: AppExtendedModel;
}) {
    const [isOpen, setIsOpen] = useState<boolean>(false);

    const form = useForm<z.input<typeof basicAuthFormZodModel>, unknown, z.output<typeof basicAuthFormZodModel>>({
        resolver: zodResolver(basicAuthFormZodModel),
        defaultValues: {
            ...basicAuth,
        },
    });

    const guarded = useFileGuardedSave(app.id);
    const saveBasicAuth = useAppSettingSave(appContracts.saveAppBasicAuth, app.id);
    const [state, formAction] = useActionState(
        (_state: ServerActionResult<unknown, unknown>, payload: z.output<typeof basicAuthFormZodModel>) =>
            guarded(["protection"], () => saveBasicAuth({ ...payload, id: basicAuth?.id })),
        initialFormState,
    );

    useFormActionResult<typeof basicAuthFormZodModel>(state, form, () => {
        form.reset();
        toast.success("Login saved");
        setIsOpen(false);
    });

    useEffect(() => {
        form.reset(basicAuth);
    }, [basicAuth, form.reset]);

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            action={formAction}
            className="contents"
            trigger={children}
            title={basicAuth ? "Edit login" : "Add login"}
            description="Visitors enter this username and password."
        >
            <DialogBody className="space-y-4">
                <InputFormField control={form.control} name="username" label="Username" />

                <InputFormField
                    control={form.control}
                    name="password"
                    label="Password"
                    inputProps={{ type: "password" }}
                />

                {state.message && <p className="text-copy-14 text-danger">{state.message}</p>}
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} />
        </ActionFormDialog>
    );
}
