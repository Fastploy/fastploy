import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { type TwoFaInputSchema, twoFaInputSchemaZod } from "@/shared/model/auth-form";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Form } from "@/web/components/ui/form";
import { authClient } from "@/web/lib/auth-client";
import { Actions } from "@/web/lib/utils/actions.utils";
import { continueTo } from "@/web/lib/utils/auth-callback.utils";
import { SignInFooter } from "./sign-in-footer";

export default function TwoFaAuthForm({ callbackUrl, onSignedIn }: { callbackUrl: string; onSignedIn?: () => void }) {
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

    return (
        <Card className="w-full">
            <CardHeader>
                <CardTitle>Two-factor authentication</CardTitle>
                <CardDescription>Enter the code from your authenticator app.</CardDescription>
            </CardHeader>
            <Form {...form}>
                <form method="post" onSubmit={Actions.handler(form.handleSubmit(authWith2Fa))} className="space-y-8">
                    <CardContent className="space-y-4">
                        <InputFormField
                            control={form.control}
                            name="twoFactorCode"
                            label="Code"
                            inputProps={{ type: "text", inputMode: "numeric", autoComplete: "one-time-code" }}
                        />
                    </CardContent>
                    <SignInFooter loading={loading} errorMessages={errorMessages} />
                </form>
            </Form>
        </Card>
    );
}
