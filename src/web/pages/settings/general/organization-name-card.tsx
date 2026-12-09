import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import { type OrganizationNameModel, organizationNameZodModel } from "@/shared/model/account.model";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { useApiForm } from "@/web/lib/api/use-api-form";

/** The Organization's name, saved through the API; the sidebar and the switcher read the new one from `/me`. */
export default function OrganizationNameCard({ name }: { name: string }) {
    const form = useForm<OrganizationNameModel>({
        resolver: zodResolver(organizationNameZodModel),
        defaultValues: { name },
    });
    const save = useApiForm(appContracts.saveOrganizationName, { form, input: (values) => ({ body: values }) });

    return (
        <SettingsFormCard
            title="Name"
            description="Shown in the sidebar, in invitations, and in Alert emails."
            form={form}
            mutation={save}
            saved="Organization renamed"
            contentClassName="max-w-md"
        >
            <InputFormField
                control={form.control}
                name="name"
                label="Organization name"
                inputProps={{ autoComplete: "organization" }}
            />
        </SettingsFormCard>
    );
}
