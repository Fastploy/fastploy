import { zodResolver } from "@hookform/resolvers/zod";
import { type ComponentProps, useState } from "react";
import { useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import { type PasswordResetInputSchema, passwordResetInputSchemaZod } from "@/shared/model/auth-form";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { PublicNotice } from "@/web/components/custom/public-page";
import { Form } from "@/web/components/ui/form";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { authClient } from "@/web/lib/auth-client";
import { useFragmentToken } from "@/web/lib/hooks/use-fragment-token";
import { Actions } from "@/web/lib/utils/actions.utils";
import { SignInFooter } from "../sign-in-footer";

type Outcome = "form" | "done" | "unusable-link";

const newLink = { href: "/auth/forgot-password", link: "Request a new link" };
const notices: Record<Exclude<Outcome, "form"> | "missing-token", ComponentProps<typeof PublicNotice>> = {
    "missing-token": { message: "This reset link is incomplete. Open the link from the email again.", ...newLink },
    "unusable-link": { message: "This reset link has expired or was already used.", ...newLink },
    done: { message: "Password changed and every session signed out. Sign in with your new password." },
};

export default function ResetPasswordForm() {
    const token = useFragmentToken();
    const form = useForm<PasswordResetInputSchema>({
        resolver: zodResolver(passwordResetInputSchemaZod),
        defaultValues: { newPassword: "", confirmNewPassword: "" },
    });
    const [errorMessages, setErrorMessages] = useState<string>();
    const [loading, setLoading] = useState(false);
    const [outcome, setOutcome] = useState<Outcome>("form");
    const screen = useApiMutation(appContracts.screenPassword, { problems: "caller" });

    const resetPassword = async ({ newPassword }: PasswordResetInputSchema) => {
        setLoading(true);
        setErrorMessages(undefined);
        try {
            const refused = await screen.mutateAsync({ body: { password: newPassword } }).then(
                () => undefined,
                (error: unknown) => presentFailure(error).summary,
            );
            if (refused) throw new Error(refused);
            const { error } = await authClient.resetPassword({ newPassword, token });
            if (error?.code === "INVALID_TOKEN") return setOutcome("unusable-link");
            if (error) throw new Error(error.message ?? "Couldn't change your password. Try again.");
            setOutcome("done");
        } catch (e) {
            setErrorMessages(e instanceof Error ? e.message : String(e));
        } finally {
            setLoading(false);
        }
    };

    if (token === undefined) return null;
    if (!token) return <PublicNotice {...notices["missing-token"]} />;
    if (outcome !== "form") return <PublicNotice {...notices[outcome]} />;

    return (
        <Form {...form}>
            <form method="post" onSubmit={Actions.handler(form.handleSubmit(resetPassword))} className="pb-form">
                <InputFormField
                    control={form.control}
                    name="newPassword"
                    label="New password"
                    description="At least 12 characters."
                    inputProps={{ type: "password", autoComplete: "new-password" }}
                />
                <InputFormField
                    control={form.control}
                    name="confirmNewPassword"
                    label="Confirm new password"
                    inputProps={{ type: "password", autoComplete: "new-password" }}
                />
                <SignInFooter loading={loading} errorMessages={errorMessages} label="Change password" />
            </form>
        </Form>
    );
}
