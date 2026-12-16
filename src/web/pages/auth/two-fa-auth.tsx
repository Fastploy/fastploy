import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { type TwoFaInputSchema, twoFaInputSchemaZod } from "@/shared/model/auth-form";
import { PublicTakeover, PublicTitle } from "@/web/components/custom/public-page";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";
import { continueTo } from "@/web/lib/utils/auth-callback.utils";
import { BackButton, CodeInputs } from "./code-inputs";
import { SignInFooter } from "./sign-in-footer";

/**
 * The code from the authenticator app, after the password. On the sign-in page it takes the whole card and can go
 * back (`onBack`); in the sign-in dialog it stands where the password form was.
 */
export default function TwoFaAuthForm({
    callbackUrl,
    onSignedIn,
    onBack,
}: {
    callbackUrl: string;
    onSignedIn?: () => void;
    onBack?: () => void;
}) {
    const form = useForm<TwoFaInputSchema>({
        resolver: zodResolver(twoFaInputSchemaZod),
        defaultValues: {
            twoFactorCode: "",
        },
    });

    const [errorMessages, setErrorMessages] = useState<string | undefined>(undefined);
    const [loading, setLoading] = useState<boolean>(false);

    const authWith2Fa = async (data: TwoFaInputSchema) => {
        setLoading(true);
        setErrorMessages(undefined);
        try {
            const { error } = await authClient.twoFactor.verifyTotp({
                code: data.twoFactorCode,
                trustDevice: false,
            });
            if (error) {
                throw new Error(error.message ?? "That code didn't work. Try the next one.");
            }
            if (onSignedIn) onSignedIn();
            else window.location.assign(continueTo(callbackUrl));
        } catch (e) {
            setErrorMessages(e instanceof Error ? e.message : String(e));
        } finally {
            setLoading(false);
        }
    };

    const invalid = form.formState.errors.twoFactorCode;
    return (
        <PublicTakeover>
            {onBack && <BackButton onClick={onBack} />}
            <PublicTitle
                title={onBack ? "Two-factor authentication" : undefined}
                lede="Enter the code from your authenticator app."
            />
            <form method="post" onSubmit={Actions.handler(form.handleSubmit(authWith2Fa))} className="pb-form">
                <CodeInputs
                    invalid={!!invalid}
                    describedBy={invalid ? "two-factor-error" : undefined}
                    onChange={(code) => form.setValue("twoFactorCode", code, { shouldValidate: !!invalid })}
                />
                {invalid && (
                    <p id="two-factor-error" className="pb-error">
                        Enter all six digits.
                    </p>
                )}
                <SignInFooter loading={loading} errorMessages={errorMessages} />
            </form>
        </PublicTakeover>
    );
}
