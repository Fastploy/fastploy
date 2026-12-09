import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import { type ProfileNameModel, profileNameZodModel } from "@/shared/model/account.model";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { useApiForm } from "@/web/lib/api/use-api-form";

export default function ProfileNameCard({ name }: { name: string }) {
    const form = useForm<ProfileNameModel>({
        resolver: zodResolver(profileNameZodModel),
        defaultValues: { name },
    });
    const save = useApiForm(appContracts.saveProfileName, { form, input: (values) => ({ body: values }) });

    return (
        <SettingsFormCard
            title="Name"
            description="How your team sees you in Fastploy."
            form={form}
            mutation={save}
            saved="Name saved"
            contentClassName="max-w-md"
        >
            <InputFormField
                control={form.control}
                name="name"
                label="Full name"
                inputProps={{ autoComplete: "name" }}
            />
        </SettingsFormCard>
    );
}
