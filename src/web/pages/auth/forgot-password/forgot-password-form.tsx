import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { type PasswordResetRequestInputSchema, passwordResetRequestInputSchemaZod } from "@/shared/model/auth-form";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Card, CardContent } from "@/web/components/ui/card";
import { Form } from "@/web/components/ui/form";
import { Link } from "@/web/components/ui/link";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";
import { AuthNotice, SignInFooter } from "../sign-in-footer";

/** The same answer for every address, so the page never tells whether an account exists. */
const SENT_MESSAGE = "If an account uses this email, a reset link is on its way. It works once, for one hour.";

export default function ForgotPasswordForm() {
    const form = useForm<PasswordResetRequestInputSchema>({
        resolver: zodResolver(passwordResetRequestInputSchemaZod),
        defaultValues: { email: "" },
    });
    const [errorMessages, setErrorMessages] = useState<string>();
    const [loading, setLoading] = useState(false);
    const [sent, setSent] = useState(false);

    const requestReset = async ({ email }: PasswordResetRequestInputSchema) => {
        setLoading(true);
        setErrorMessages(undefined);
        try {
            const { error } = await authClient.requestPasswordReset({ email });
            if (error) throw new Error(error.message ?? "Couldn't send a reset link. Try again.");
            setSent(true);
        } catch (e) {
            setErrorMessages(e instanceof Error ? e.message : String(e));
        } finally {
            setLoading(false);
        }
    };

    if (sent) return <AuthNotice message={SENT_MESSAGE} />;

    return (
        <Card className="w-full">
            <Form {...form}>
                <form method="post" onSubmit={Actions.handler(form.handleSubmit(requestReset))} className="space-y-8">
                    <CardContent className="space-y-4 pt-6">
                        <InputFormField
                            control={form.control}
                            name="email"
                            label="Email"
                            inputProps={{ type: "email", autoComplete: "email" }}
                        />
                        <Link href="/auth" className="block text-sm text-muted-foreground underline">
                            Back to sign in
                        </Link>
                    </CardContent>
                    <SignInFooter loading={loading} errorMessages={errorMessages} label="Send reset link" />
                </form>
            </Form>
        </Card>
    );
}
