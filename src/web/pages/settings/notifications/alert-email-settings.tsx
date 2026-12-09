import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import { type AlertEmailSettingsModel, alertEmailSettingsZodModel } from "@/shared/model/alert.model";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { SwitchFormField } from "@/web/components/custom/switch-form-field";
import { useApiForm } from "@/web/lib/api/use-api-form";

export default function AlertEmailSettings({
    settings,
    emailAvailable,
}: {
    settings: AlertEmailSettingsModel;
    emailAvailable: boolean;
}) {
    const form = useForm<AlertEmailSettingsModel>({
        resolver: zodResolver(alertEmailSettingsZodModel),
        defaultValues: settings,
    });
    const save = useApiForm(appContracts.saveAlertEmailSettings, { form, input: (values) => ({ body: values }) });

    return (
        <SettingsFormCard
            title="Alert emails"
            description={
                emailAvailable
                    ? "Sent when an Alert opens and when it resolves."
                    : "Email isn't set up yet. Alerts show on the Alerts page and Webhooks."
            }
            form={form}
            mutation={save}
            saved="Alert emails saved"
        >
            <SwitchFormField
                control={form.control}
                name="organization"
                label="Email owners and admins"
                description="Off stops Alert emails for everyone."
            />
            <SwitchFormField control={form.control} name="me" label="Email me" />
        </SettingsFormCard>
    );
}
