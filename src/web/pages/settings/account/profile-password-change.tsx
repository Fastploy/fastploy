import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { type ProfilePasswordChangeModel, profilePasswordChangeZodModel } from "@/shared/model/update-password.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Button } from "@/web/components/ui/button";
import { DialogBody } from "@/web/components/ui/dialog";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { SetRow } from "../settings-parts";

const EMPTY: ProfilePasswordChangeModel = { oldPassword: "", newPassword: "", confirmNewPassword: "" };

/** The password, and Change: the current one, then the new one twice. Changing it signs out the other devices. */
export default function ProfilePasswordChange() {
    const [open, setOpen] = useState(false);
    const form = useForm<ProfilePasswordChangeModel>({
        resolver: zodResolver(profilePasswordChangeZodModel),
        defaultValues: EMPTY,
    });
    const change = useApiForm(appContracts.changePassword, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: () => {
            toast.success("Password changed");
            form.reset(EMPTY);
            setOpen(false);
        },
    });

    return (
        <SetRow label="Password" hint="Changing it signs out your other devices.">
            <ActionFormDialog
                open={open}
                onOpenChange={(next) => {
                    setOpen(next);
                    if (!next) form.reset(EMPTY);
                }}
                size="sm"
                form={form}
                mutation={change}
                className="contents"
                trigger={
                    <Button type="button" size="sm" variant="outline">
                        Change
                    </Button>
                }
                title="Change password"
                description="Changing it signs out your other devices."
            >
                <DialogBody className="space-y-4">
                    <InputFormField
                        control={form.control}
                        name="oldPassword"
                        label="Current password"
                        inputProps={{ type: "password", autoComplete: "current-password" }}
                    />
                    <InputFormField
                        control={form.control}
                        name="newPassword"
                        label="New password"
                        description="At least 12 characters."
                        inputProps={{ type: "password", autoComplete: "new-password" }}
                    />
                    <InputFormField
                        control={form.control}
                        name="confirmNewPassword"
                        label="Confirm new password"
                        inputProps={{ type: "password", autoComplete: "new-password" }}
                    />
                </DialogBody>
                <DialogFormFooter onCancel={() => setOpen(false)} submitLabel="Change password" />
            </ActionFormDialog>
        </SetRow>
    );
}
