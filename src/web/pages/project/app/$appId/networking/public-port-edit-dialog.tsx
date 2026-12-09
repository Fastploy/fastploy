import { zodResolver } from "@hookform/resolvers/zod";
import type { AppPublicPort } from "@prisma/client";
import { useActionState, useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { appPublicPortEditZodModel, type PublicPortEditModel } from "@/shared/model/public-port-edit.model";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { SwitchFormField } from "@/web/components/custom/switch-form-field";
import { DialogBody } from "@/web/components/ui/dialog";
import { FormControl } from "@/web/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { initialFormState } from "@/web/lib/utils/form.utils";
import { useFileGuardedSave } from "../managed-by-file";
import { useAppSettingSave } from "../use-app-setting-save";

export default function PublicPortEditDialog({
    children,
    appPublicPort,
    appId,
}: {
    children: React.ReactNode;
    appPublicPort?: AppPublicPort;
    appId: string;
}) {
    const [isOpen, setIsOpen] = useState<boolean>(false);

    const form = useForm<
        z.input<typeof appPublicPortEditZodModel>,
        unknown,
        z.output<typeof appPublicPortEditZodModel>
    >({
        resolver: zodResolver(appPublicPortEditZodModel),
        defaultValues: appPublicPort ? formValues(appPublicPort) : { protocol: "TCP", keepClientAddress: false },
    });

    const guarded = useFileGuardedSave(appId);
    const savePublicPort = useAppSettingSave(appContracts.saveAppPublicPort, appId);
    const [state, formAction] = useActionState(
        (_state: ServerActionResult<unknown, unknown>, payload: PublicPortEditModel) =>
            guarded(["publicPorts"], () => savePublicPort({ ...payload, id: appPublicPort?.id })),
        initialFormState,
    );

    useFormActionResult<typeof appPublicPortEditZodModel>(state, form, () => {
        form.reset();
        toast.success("TCP/UDP port saved", { description: "Its address is in the list, ready to copy." });
        setIsOpen(false);
    });

    useEffect(() => {
        if (appPublicPort) form.reset(formValues(appPublicPort));
    }, [appPublicPort, form.reset]);

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            action={formAction}
            className="contents"
            trigger={children}
            title={appPublicPort ? "Edit TCP/UDP port" : "Add TCP/UDP port"}
            description="Reachable on every Web traffic Server's address at once. An App that tells clients its port, such as for WebRTC or QUIC, must listen on the public port too."
        >
            <DialogBody className="space-y-4">
                <InputFormField
                    control={form.control}
                    name="port"
                    label="App port"
                    inputProps={{ type: "number", placeholder: "8080" }}
                />

                <InputFormField
                    control={form.control}
                    name="publicPort"
                    label="Public port"
                    description="Leave it empty for a free one, or ask for a free number from 1024 to 65535."
                    inputProps={{ type: "number", placeholder: "Any free port" }}
                />

                <LabeledFormField
                    control={form.control}
                    name="protocol"
                    label="Protocol"
                    render={({ field }) => (
                        <Select onValueChange={field.onChange} value={field.value}>
                            <FormControl>
                                <SelectTrigger>
                                    <SelectValue placeholder="Select protocol" />
                                </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                                <SelectItem value="TCP">TCP</SelectItem>
                                <SelectItem value="UDP">UDP</SelectItem>
                            </SelectContent>
                        </Select>
                    )}
                />

                <SwitchFormField
                    control={form.control}
                    name="keepClientAddress"
                    label="Keep the client's address"
                    description="The App sees each client's own address. It answers only on Web traffic Servers running one of its Replicas, so its Replicas run only on Servers with the Apps and Web traffic roles."
                />

                {state.message && <p className="text-danger text-sm">{state.message}</p>}
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} />
        </ActionFormDialog>
    );
}

function formValues(publicPort: AppPublicPort) {
    return {
        port: publicPort.port,
        publicPort: publicPort.publicPort,
        protocol: publicPort.protocol as "TCP" | "UDP",
        keepClientAddress: publicPort.keepClientAddress,
    };
}
