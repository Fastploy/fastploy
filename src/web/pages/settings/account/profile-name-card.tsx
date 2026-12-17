import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { type ProfileNameModel, profileNameZodModel } from "@/shared/model/account.model";
import { Avatar } from "@/web/components/ui/avatar";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { SetFormSection } from "../settings-parts";
import EmailChangeRow from "./email-change-card";

/** The person's name beside their picture, saved through the API, and the email they sign in with. */
export default function ProfileSection({
    name,
    email,
    emailAvailable,
}: {
    name: string;
    email: string;
    emailAvailable: boolean;
}) {
    const form = useForm<ProfileNameModel>({
        resolver: zodResolver(profileNameZodModel),
        defaultValues: { name },
    });
    const save = useApiForm(appContracts.saveProfileName, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: () => toast.success("Name saved"),
    });

    return (
        <SetFormSection
            id="profile"
            title="Profile"
            description="How your team sees you in Fastploy."
            form={form}
            save={save}
            after={<EmailChangeRow email={email} emailAvailable={emailAvailable} />}
        >
            <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                    <FormItem className="gap-2">
                        <FormLabel>Full name</FormLabel>
                        <div className="st-name-line">
                            <Avatar name={field.value || name} size="xl" />
                            <FormControl>
                                <Input {...field} autoComplete="name" />
                            </FormControl>
                        </div>
                        <FormMessage />
                    </FormItem>
                )}
            />
        </SetFormSection>
    );
}
