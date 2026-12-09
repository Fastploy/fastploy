import { zodResolver } from "@hookform/resolvers/zod";
import type { AppPort } from "@prisma/client";
import { useActionState, useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { type AppPortModel, appPortZodModel } from "@/shared/model/default-port.model";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { DialogBody } from "@/web/components/ui/dialog";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { initialFormState } from "@/web/lib/utils/form.utils";
import { deployNowAction } from "../deploy-now";
import { useFileGuardedSave } from "../managed-by-file";
import { useAppSettingSave } from "../use-app-setting-save";

export default function DefaultPortEditDialog({
    children,
    appPort,
    appId,
}: {
    children: React.ReactNode;
    appPort?: AppPort;
    appId: string;
}) {
    const [isOpen, setIsOpen] = useState<boolean>(false);

    const form = useForm<z.input<typeof appPortZodModel>, unknown, z.output<typeof appPortZodModel>>({
        resolver: zodResolver(appPortZodModel),
        defaultValues: { port: appPort?.port ?? "", protocol: appPort?.protocol === "UDP" ? "UDP" : "TCP" },
    });

    const guarded = useFileGuardedSave(appId);
    const savePort = useAppSettingSave(appContracts.saveAppPort, appId);
    const [state, formAction] = useActionState(
        (_state: ServerActionResult<unknown, unknown>, payload: AppPortModel) =>
            guarded(["appPorts"], () => savePort({ ...payload, id: appPort?.id })),
        initialFormState,
    );

    useFormActionResult<typeof appPortZodModel>(state, form, () => {
        form.reset({ port: "", protocol: "TCP" });
        toast.success("Port saved", {
            description: "Deploy the App to apply it.",
            action: deployNowAction(appId),
        });
        setIsOpen(false);
    });

    useEffect(() => {
        form.reset({ port: appPort?.port ?? "", protocol: appPort?.protocol === "UDP" ? "UDP" : "TCP" });
    }, [appPort, form.reset]);

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            action={formAction}
            className="contents"
            trigger={children}
            title={appPort ? "Edit port" : "Add port"}
            description="Other Apps in this Environment reach it at its private domain."
        >
            <DialogBody className="space-y-4">
                <InputFormField control={form.control} name="port" label="Port" inputProps={{ placeholder: "80" }} />

                <LabeledFormField
                    control={form.control}
                    name="protocol"
                    label="Protocol"
                    render={({ field }) => (
                        <ChoiceSelect
                            value={field.value}
                            onValueChange={field.onChange}
                            formControl
                            options={[
                                { value: "TCP", label: "TCP" },
                                { value: "UDP", label: "UDP" },
                            ]}
                        />
                    )}
                />
                {state.message && <p className="text-danger text-sm">{state.message}</p>}
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} />
        </ActionFormDialog>
    );
}
