import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup } from "@/shared/contracts/app/team";
import { type UserEditModel, userEditZodModel } from "@/shared/model/user-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import SelectFormField from "@/web/components/custom/select-form-field";
import { DialogBody } from "@/web/components/ui/dialog";
import { FormControl } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { accessDescription, accessOptions, defaultAccess } from "./access.utils";

/** Inviting someone by email with the access they get once they accept; a member's access changes in its row. */
export default function UserEditOverlay({
    children,
    userGroups,
}: {
    children: React.ReactNode;
    userGroups: TeamGroup[];
}) {
    const [isOpen, setIsOpen] = useState<boolean>(false);

    const form = useForm<UserEditModel>({
        resolver: zodResolver(userEditZodModel),
        defaultValues: { email: "", access: defaultAccess(userGroups) },
    });
    const access = useWatch({ control: form.control, name: "access" });

    const save = useApiForm(appContracts.saveMember, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: () => {
            form.reset();
            toast.success("Invitation sent");
            setIsOpen(false);
        },
    });

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            mutation={save}
            className="contents"
            trigger={children}
            title="Invite member"
            description="They get this access once they accept."
        >
            <DialogBody className="space-y-4">
                <LabeledFormField
                    control={form.control}
                    name="email"
                    label={<>Email</>}
                    render={({ field }) => (
                        <FormControl>
                            <Input type="email" {...field} />
                        </FormControl>
                    )}
                />

                <SelectFormField
                    form={form}
                    name="access"
                    label="Access"
                    values={accessOptions(userGroups)}
                    formDescription={accessDescription(access, userGroups)}
                />
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} submitLabel="Send invitation" />
        </ActionFormDialog>
    );
}
