import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { type EmailChangeModel, emailChangeZodModel } from "@/shared/model/account.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Button } from "@/web/components/ui/button";
import { DialogBody } from "@/web/components/ui/dialog";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { SetRow } from "../settings-parts";

/**
 * The email the person signs in with, and Change: a new address takes effect only after the current inbox approves it
 * and the new one is verified.
 */
export default function EmailChangeRow({ email, emailAvailable }: { email: string; emailAvailable: boolean }) {
    const [open, setOpen] = useState(false);
    const form = useForm<EmailChangeModel>({
        resolver: zodResolver(emailChangeZodModel),
        defaultValues: { newEmail: "" },
    });
    const request = useApiForm(appContracts.requestEmailChange, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: ({ message }) => {
            toast.success(message);
            form.reset();
            setOpen(false);
        },
    });

    return (
        <SetRow label="Email" hint={emailAvailable ? email : `${email} · Email changes aren't available yet.`}>
            {emailAvailable && (
                <ActionFormDialog
                    open={open}
                    onOpenChange={(next) => {
                        setOpen(next);
                        if (!next) form.reset();
                    }}
                    size="sm"
                    form={form}
                    mutation={request}
                    className="contents"
                    trigger={
                        <Button type="button" size="sm" variant="outline">
                            Change
                        </Button>
                    }
                    title="Change email"
                    description="We'll ask you to confirm from both inboxes."
                >
                    <DialogBody>
                        <InputFormField
                            control={form.control}
                            name="newEmail"
                            label="New email"
                            inputProps={{ type: "email", autoComplete: "email" }}
                        />
                    </DialogBody>
                    <DialogFormFooter onCancel={() => setOpen(false)} submitLabel="Change email" />
                </ActionFormDialog>
            )}
        </SetRow>
    );
}
