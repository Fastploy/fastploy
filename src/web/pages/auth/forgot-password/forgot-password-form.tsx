import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { type PasswordResetRequestInputSchema, passwordResetRequestInputSchemaZod } from "@/shared/model/auth-form";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { PublicNotice } from "@/web/components/custom/public-page";
import { Form } from "@/web/components/ui/form";
import { Link } from "@/web/components/ui/link";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";
import { SignInFooter } from "../sign-in-footer";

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

    if (sent) return <PublicNotice message={SENT_MESSAGE} />;

    return (
        <Form {...form}>
            <form method="post" onSubmit={Actions.handler(form.handleSubmit(requestReset))} className="pb-form">
                <InputFormField
                    control={form.control}
                    name="email"
                    label="Email"
                    inputProps={{ type: "email", autoComplete: "email" }}
                />
                <Link href="/auth" className="pb-text-link">
                    Back to sign in
                </Link>
                <SignInFooter loading={loading} errorMessages={errorMessages} label="Send reset link" />
            </form>
        </Form>
    );
}
