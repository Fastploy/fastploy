import { zodResolver } from "@hookform/resolvers/zod";
import { type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import {
    type BackupCodeInputSchema,
    backupCodeInputSchemaZod,
    type TwoFaInputSchema,
    twoFaInputSchemaZod,
} from "@/shared/model/auth-form";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { PublicTakeover, PublicTitle } from "@/web/components/custom/public-page";
import { Form } from "@/web/components/ui/form";
import { Actions } from "@/web/lib/utils/actions.utils";
import { continueTo } from "@/web/lib/utils/auth-callback.utils";
import { BackButton, CodeInputs } from "./code-inputs";
import { signInWithAuthenticatorCode, signInWithBackupCode } from "./second-factor.utils";
import { SignInFooter } from "./sign-in-footer";

/** `check` signs the person in, or throws why Fastploy refused the code. */
function useSecondStep(callbackUrl: string, onSignedIn?: () => void) {
    const [error, setError] = useState<string | undefined>(undefined);
    const [loading, setLoading] = useState(false);
    const signIn = async (check: () => Promise<void>) => {
        setLoading(true);
        setError(undefined);
        try {
            await check();
            if (onSignedIn) onSignedIn();
            else window.location.assign(continueTo(callbackUrl));
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setLoading(false);
        }
    };
    return { signIn, loading, error };
}

/**
 * The code from the authenticator app, or a backup code, after the password. On the sign-in page it takes the whole
 * card and can go back (`onBack`); in the sign-in dialog it stands where the password form was.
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
    const [usesBackupCode, setUsesBackupCode] = useState(false);
    const CodeForm = usesBackupCode ? BackupCodeForm : AuthenticatorCodeForm;
    return (
        <PublicTakeover>
            {onBack && <BackButton onClick={onBack} />}
            <PublicTitle
                title={onBack ? "Two-factor authentication" : undefined}
                lede={
                    usesBackupCode
                        ? "Enter one of the backup codes you saved. Each works once."
                        : "Enter the code from your authenticator app."
                }
            />
            <CodeForm callbackUrl={callbackUrl} onSignedIn={onSignedIn}>
                <button
                    type="button"
                    className="pb-text-link focus-visible:focus-ring"
                    onClick={() => setUsesBackupCode(!usesBackupCode)}
                >
                    {usesBackupCode ? "Use your authenticator app" : "Use a backup code"}
                </button>
            </CodeForm>
        </PublicTakeover>
    );
}

type CodeFormProps = { callbackUrl: string; onSignedIn?: () => void; children: ReactNode };

function AuthenticatorCodeForm({ callbackUrl, onSignedIn, children }: CodeFormProps) {
    const form = useForm<TwoFaInputSchema>({
        resolver: zodResolver(twoFaInputSchemaZod),
        defaultValues: { twoFactorCode: "" },
    });
    const { signIn, loading, error } = useSecondStep(callbackUrl, onSignedIn);
    const submit = (data: TwoFaInputSchema) => signIn(() => signInWithAuthenticatorCode(data.twoFactorCode));

    const invalid = form.formState.errors.twoFactorCode;
    return (
        <form method="post" onSubmit={Actions.handler(form.handleSubmit(submit))} className="pb-form">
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
            {children}
            <SignInFooter loading={loading} errorMessages={error} />
        </form>
    );
}

function BackupCodeForm({ callbackUrl, onSignedIn, children }: CodeFormProps) {
    const form = useForm<BackupCodeInputSchema>({
        resolver: zodResolver(backupCodeInputSchemaZod),
        defaultValues: { backupCode: "" },
    });
    const { signIn, loading, error } = useSecondStep(callbackUrl, onSignedIn);
    const submit = (data: BackupCodeInputSchema) => signIn(() => signInWithBackupCode(data.backupCode));

    return (
        <Form {...form}>
            <form method="post" onSubmit={Actions.handler(form.handleSubmit(submit))} className="pb-form">
                <InputFormField
                    control={form.control}
                    name="backupCode"
                    label="Backup code"
                    inputProps={{ autoFocus: true, autoComplete: "off", autoCapitalize: "none", spellCheck: false }}
                />
                {children}
                <SignInFooter loading={loading} errorMessages={error} />
            </form>
        </Form>
    );
}
