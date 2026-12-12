import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { type AuthFormInputSchema, authFormInputSchemaZod } from "@/shared/model/auth-form";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Card, CardContent } from "@/web/components/ui/card";
import { Form } from "@/web/components/ui/form";
import { Link } from "@/web/components/ui/link";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";
import { continueTo } from "@/web/lib/utils/auth-callback.utils";
import { SignInFooter } from "./sign-in-footer";
import TwoFaAuthForm from "./two-fa-auth";

/**
 * Why sign-in refused, as the form says it. An unverified address gets a new verification link that keeps the
 * callback, such as an invitation, which Better Auth's own link on sign-in would lose.
 */
async function refusal(error: { code?: string; message?: string }, email: string, callbackUrl: string) {
    if (error.code !== "EMAIL_NOT_VERIFIED") return error.message ?? "Couldn't sign in. Try again.";
    const sent = await authClient.sendVerificationEmail({ email, callbackURL: callbackUrl }).catch(() => undefined);
    return sent && !sent.error
        ? "Verify your email first. We just sent you a new link."
        : "Verify your email first. Couldn't send a new link: try again in a minute.";
}

/** `onSignedIn` keeps the person where they are, as the sign-in prompt does; without it they go to `callbackUrl`. */
export default function UserLoginForm({ callbackUrl, onSignedIn }: { callbackUrl: string; onSignedIn?: () => void }) {
    const form = useForm<AuthFormInputSchema>({
        resolver: zodResolver(authFormInputSchemaZod),
        defaultValues: {
            email: "",
            password: "",
        },
    });

    const [errorMessages, setErrorMessages] = useState<string | undefined>(undefined);
    const [loading, setLoading] = useState<boolean>(false);
    const [requiresTwoFactor, setRequiresTwoFactor] = useState(false);

    const login = async (data: AuthFormInputSchema) => {
        setLoading(true);
        setErrorMessages(undefined);
        try {
            const { data: authData, error } = await authClient.signIn.email({
                email: data.email,
                password: data.password,
            });
            if (error) throw new Error(await refusal(error, data.email, callbackUrl));
            if (authData && "twoFactorRedirect" in authData && authData.twoFactorRedirect) {
                setRequiresTwoFactor(true);
                return;
            }
            if (onSignedIn) onSignedIn();
            else window.location.assign(continueTo(callbackUrl));
        } catch (e) {
            setErrorMessages(e instanceof Error ? e.message : String(e));
        } finally {
            setLoading(false);
        }
    };

    if (requiresTwoFactor) {
        return <TwoFaAuthForm callbackUrl={callbackUrl} onSignedIn={onSignedIn} />;
    }

    return (
        <Card className="w-full">
            <Form {...form}>
                <form method="post" onSubmit={Actions.handler(form.handleSubmit(login))} className="space-y-8">
                    <CardContent className="space-y-4 pt-6">
                        <InputFormField
                            control={form.control}
                            name="email"
                            label="Email"
                            inputProps={{ type: "email", autoComplete: "email" }}
                        />

                        <InputFormField
                            control={form.control}
                            name="password"
                            label="Password"
                            inputProps={{ type: "password", autoComplete: "current-password" }}
                        />
                        <Link href="/auth/forgot-password" className="block text-sm text-muted-foreground underline">
                            Forgot password?
                        </Link>
                    </CardContent>
                    <SignInFooter loading={loading} errorMessages={errorMessages} />
                </form>
            </Form>
        </Card>
    );
}
