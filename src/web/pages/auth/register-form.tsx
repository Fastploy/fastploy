import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import { type RegisterFormInputSchema, registgerFormInputSchemaZod } from "@/shared/model/auth-form";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { PublicNotice } from "@/web/components/custom/public-page";
import { Form } from "@/web/components/ui/form";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";
import { continueTo } from "@/web/lib/utils/auth-callback.utils";
import { SignInFooter } from "./sign-in-footer";
import { VerifyEmailNotice } from "./verify-email-notice";

/** Signs the new account in with the password it was created with; a failure leaves it to the sign-in form. */
async function signInNewAccount(email: string, password: string, callbackUrl: string) {
    try {
        const { error } = await authClient.signIn.email({ email: email.toLowerCase(), password });
        if (error) return "Account created. You can now sign in.";
    } catch {
        return "Account created. You can now sign in.";
    }
    window.location.assign(continueTo(callbackUrl));
    return "Account created. Signing you in…";
}

export default function UserRegistrationForm({
    callbackUrl,
    invited = false,
}: {
    callbackUrl: string;
    /** Signing up from an invitation: the person joins that Organization and names none of their own. */
    invited?: boolean;
}) {
    const form = useForm<RegisterFormInputSchema>({
        resolver: zodResolver(registgerFormInputSchemaZod),
        defaultValues: {
            name: "",
            email: "",
            organizationName: "",
            password: "",
            confirmPassword: "",
            callbackURL: callbackUrl,
        },
    });
    // Success replaces the form with what happens next.
    const [notice, setNotice] = useState<string>();
    const [verifying, setVerifying] = useState<string>();
    const register = useApiForm(appContracts.registerAccount, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: ({ next }, { email, password }) => {
            if (next === "verify") return setVerifying(email);
            // signInNewAccount answers every failure with a notice of its own.
            CatchUtils.detach(signInNewAccount(email, password, callbackUrl).then(setNotice), "Sign-in after sign-up");
        },
    });

    if (verifying) return <VerifyEmailNotice email={verifying} callbackUrl={callbackUrl} />;
    if (notice) return <PublicNotice message={notice} />;

    return (
        <Form {...form}>
            <form method="post" onSubmit={Actions.handler(register.submit)} className="pb-form">
                <InputFormField
                    control={form.control}
                    name="name"
                    label="Name"
                    description="How your team sees you in Fastploy."
                    inputProps={{ autoComplete: "name" }}
                />

                <InputFormField
                    control={form.control}
                    name="email"
                    label="Email"
                    inputProps={{ type: "email", autoComplete: "email", placeholder: "you@company.com" }}
                />

                {invited ? (
                    <p className="text-copy-13 text-muted-foreground">You join the Organization that invited you.</p>
                ) : (
                    <InputFormField
                        control={form.control}
                        name="organizationName"
                        label="Organization name (optional)"
                        description="Invited to an Organization? Leave this empty to join only theirs."
                        inputProps={{ autoComplete: "organization" }}
                    />
                )}

                <InputFormField
                    control={form.control}
                    name="password"
                    label="Password"
                    description="At least 12 characters."
                    inputProps={{ type: "password", autoComplete: "new-password" }}
                />

                <InputFormField
                    control={form.control}
                    name="confirmPassword"
                    label="Confirm password"
                    inputProps={{ type: "password", autoComplete: "new-password" }}
                />
                <SignInFooter
                    loading={register.isPending}
                    errorMessages={register.problem?.summary}
                    label="Create account"
                />
            </form>
        </Form>
    );
}
