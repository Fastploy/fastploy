import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import { type EmailChangeModel, emailChangeZodModel } from "@/shared/model/account.model";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Form } from "@/web/components/ui/form";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { Actions } from "@/web/lib/utils/actions.utils";

/** A new address takes effect only after the current inbox approves it and the new one is verified. */
export default function EmailChangeCard({ email, emailAvailable }: { email: string; emailAvailable: boolean }) {
    const form = useForm<EmailChangeModel>({
        resolver: zodResolver(emailChangeZodModel),
        defaultValues: { newEmail: "" },
    });
    const [sent, setSent] = useState<string>();
    const request = useApiForm(appContracts.requestEmailChange, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: ({ message }) => {
            setSent(message);
            form.reset();
        },
    });

    return (
        <Card>
            <CardHeader>
                <CardTitle>Email</CardTitle>
                <CardDescription>
                    You sign in with {email}.{" "}
                    {emailAvailable
                        ? "We'll ask you to confirm from both inboxes."
                        : "Email changes aren't available yet."}
                </CardDescription>
            </CardHeader>
            {emailAvailable && (
                <Form {...form}>
                    <form onSubmit={Actions.handler(request.submit)}>
                        <CardContent className="max-w-md space-y-4">
                            <InputFormField
                                control={form.control}
                                name="newEmail"
                                label="New email"
                                inputProps={{ type: "email", autoComplete: "email" }}
                            />
                            {sent && (
                                <p role="status" className="text-copy-13 text-muted-foreground">
                                    {sent}
                                </p>
                            )}
                        </CardContent>
                        <CardFooter className="gap-4">
                            <SubmitButton pending={request.isPending}>Change email</SubmitButton>
                            {request.problem && <p className="text-sm text-danger">{request.problem.summary}</p>}
                        </CardFooter>
                    </form>
                </Form>
            )}
        </Card>
    );
}
