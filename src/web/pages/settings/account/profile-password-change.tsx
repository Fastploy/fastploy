import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { type ProfilePasswordChangeModel, profilePasswordChangeZodModel } from "@/shared/model/update-password.model";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Form } from "@/web/components/ui/form";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { Actions } from "@/web/lib/utils/actions.utils";

const EMPTY: ProfilePasswordChangeModel = { oldPassword: "", newPassword: "", confirmNewPassword: "" };

export default function ProfilePasswordChange() {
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
        },
    });

    return (
        <Card>
            <CardHeader>
                <CardTitle>Password</CardTitle>
                <CardDescription>Changing it signs out your other devices.</CardDescription>
            </CardHeader>
            <Form {...form}>
                <form onSubmit={Actions.handler(change.submit)}>
                    <CardContent className="max-w-md space-y-4">
                        <InputFormField
                            control={form.control}
                            name="oldPassword"
                            label="Current password"
                            inputProps={{ type: "password" }}
                        />
                        <InputFormField
                            control={form.control}
                            name="newPassword"
                            label="New password"
                            description="At least 12 characters."
                            inputProps={{ type: "password" }}
                        />
                        <InputFormField
                            control={form.control}
                            name="confirmNewPassword"
                            label="Confirm new password"
                            inputProps={{ type: "password" }}
                        />
                    </CardContent>
                    <CardFooter className="gap-4">
                        <SubmitButton pending={change.isPending}>Change password</SubmitButton>
                        {change.problem && <p className="text-danger text-sm">{change.problem.summary}</p>}
                    </CardFooter>
                </form>
            </Form>
        </Card>
    );
}
