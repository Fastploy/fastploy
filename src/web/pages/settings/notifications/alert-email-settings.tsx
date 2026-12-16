import { zodResolver } from "@hookform/resolvers/zod";
import type { ReactNode } from "react";
import { type Control, useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { type AlertEmailSettingsModel, alertEmailSettingsZodModel } from "@/shared/model/alert.model";
import { FormControl, FormField, FormItem } from "@/web/components/ui/form";
import { Switch } from "@/web/components/ui/switch";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { SetFormSection, SetRow } from "../settings-parts";

/** Whether Alert emails go to the owners and admins at all, and to the signed-in person. */
export default function AlertEmailSettings({
    settings,
    emailAvailable,
    email,
}: {
    settings: AlertEmailSettingsModel;
    emailAvailable: boolean;
    /** The signed-in person's address, where "Email me" sends. */
    email?: string;
}) {
    const form = useForm<AlertEmailSettingsModel>({
        resolver: zodResolver(alertEmailSettingsZodModel),
        defaultValues: settings,
    });
    const save = useApiForm(appContracts.saveAlertEmailSettings, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: () => toast.success("Alert emails saved"),
    });

    return (
        <SetFormSection
            id="alert-emails"
            title="Alert emails"
            description={
                emailAvailable
                    ? "Sent when an Alert opens and when it resolves."
                    : "Email isn't set up yet. Alerts show on the Alerts page and Webhooks."
            }
            form={form}
            save={save}
        >
            <SwitchRow
                control={form.control}
                name="organization"
                label="Email owners and admins"
                hint="Off stops Alert emails for everyone."
            />
            <SwitchRow control={form.control} name="me" label="Email me" hint={email} />
        </SetFormSection>
    );
}

function SwitchRow({
    control,
    name,
    label,
    hint,
}: {
    control: Control<AlertEmailSettingsModel>;
    name: keyof AlertEmailSettingsModel;
    label: string;
    hint?: ReactNode;
}) {
    return (
        <FormField
            control={control}
            name={name}
            render={({ field }) => (
                <FormItem className="block">
                    <SetRow label={label} hint={hint}>
                        <FormControl>
                            <Switch aria-label={label} checked={field.value} onCheckedChange={field.onChange} />
                        </FormControl>
                    </SetRow>
                </FormItem>
            )}
        />
    );
}
