import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import { type CreateOrganizationInputSchema, createOrganizationInputSchemaZod } from "@/shared/model/auth-form";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Button } from "@/web/components/ui/button";
import { Form } from "@/web/components/ui/form";
import { Spinner } from "@/web/components/ui/spinner";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { Actions } from "@/web/lib/utils/actions.utils";

export default function CreateOrganizationForm() {
    const form = useForm<CreateOrganizationInputSchema>({
        resolver: zodResolver(createOrganizationInputSchemaZod),
        defaultValues: { organizationName: "" },
    });
    const create = useApiForm(appContracts.createOwnOrganization, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: () => window.location.assign("/"),
    });

    return (
        <Form {...form}>
            <form method="post" onSubmit={Actions.handler(create.submit)} className="w-full space-y-3">
                <InputFormField
                    control={form.control}
                    name="organizationName"
                    label="Organization name (optional)"
                    inputProps={{ autoComplete: "organization" }}
                />
                {create.problem && <p className="text-sm text-danger">{create.problem.summary}</p>}
                <Button type="submit" className="w-full" disabled={create.isPending}>
                    {create.isPending ? <Spinner className="size-6" /> : "Create an Organization"}
                </Button>
            </form>
        </Form>
    );
}
