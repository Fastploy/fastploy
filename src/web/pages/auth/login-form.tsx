import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { type AuthFormInputSchema, authFormInputSchemaZod } from "@/shared/model/auth-form";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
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

/**
 * `onSignedIn` keeps the person where they are, as the sign-in prompt does; without it they go to `callbackUrl`.
 * `standalone` is the sign-in page, where the two-factor step takes the whole card and can go back.
 */
export default function UserLoginForm({
    callbackUrl,
    onSignedIn,
    standalone = false,
}: {
    callbackUrl: string;
    onSignedIn?: () => void;
    standalone?: boolean;
}) {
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
        return (
            <TwoFaAuthForm
                callbackUrl={callbackUrl}
                onSignedIn={onSignedIn}
                onBack={standalone ? () => setRequiresTwoFactor(false) : undefined}
            />
        );
    }

    return (
        <Form {...form}>
            <form method="post" onSubmit={Actions.handler(form.handleSubmit(login))} className="pb-form">
                <InputFormField
                    control={form.control}
                    name="email"
                    label="Email"
                    inputProps={{ type: "email", autoComplete: "email" }}
                />
                <FormField
                    control={form.control}
                    name="password"
                    render={({ field }) => (
                        <FormItem>
                            <div className="pb-label-row">
                                <FormLabel>Password</FormLabel>
                                <Link href="/auth/forgot-password">Forgot password?</Link>
                            </div>
                            <FormControl>
                                <Input {...field} type="password" autoComplete="current-password" />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />
                <SignInFooter loading={loading} errorMessages={errorMessages} />
            </form>
        </Form>
    );
}
