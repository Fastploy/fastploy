import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { initialsOf } from "@/shared/format/initials";
import { type OrganizationNameModel, organizationNameZodModel } from "@/shared/model/account.model";
import { FormControl, FormField, FormItem, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { SetFormSection } from "../settings-parts";

/** The Organization's name, saved through the API; the sidebar and the switcher read the new one from `/me`. */
export default function OrganizationNameCard({ name }: { name: string }) {
    const form = useForm<OrganizationNameModel>({
        resolver: zodResolver(organizationNameZodModel),
        defaultValues: { name },
    });
    const save = useApiForm(appContracts.saveOrganizationName, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: () => toast.success("Organization renamed"),
    });

    return (
        <SetFormSection
            id="name"
            title="Name"
            description="Shown in the sidebar, in invitations, and in Alert emails."
            form={form}
            save={save}
        >
            <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                    <FormItem className="gap-2">
                        <div className="st-name-line">
                            <span className="st-org-tile" aria-hidden="true">
                                {initialsOf(field.value || name).slice(0, 1)}
                            </span>
                            <FormControl>
                                <Input
                                    {...field}
                                    aria-label="Organization name"
                                    autoComplete="organization"
                                    maxLength={64}
                                />
                            </FormControl>
                        </div>
                        <FormMessage />
                    </FormItem>
                )}
            />
        </SetFormSection>
    );
}
