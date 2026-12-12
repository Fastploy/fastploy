import { EmailButton, EmailLayout, EmailText } from "./email-layout";

/** Sent instead of telling the sign-up form the address is taken. */
export function SignUpAttemptEmail({ signInUrl }: { signInUrl: string }) {
    return (
        <EmailLayout
            preview="Someone tried to create a Fastploy account with this email."
            heading="You already have a Fastploy account"
            footer="If this was not you, ignore this email."
        >
            <EmailText>
                Someone tried to create a Fastploy account with this email, which already has one. Sign in, or choose
                Forgot password on the sign-in page.
            </EmailText>
            <EmailButton href={signInUrl}>Sign in to Fastploy</EmailButton>
        </EmailLayout>
    );
}

SignUpAttemptEmail.PreviewProps = { signInUrl: "https://fastploy.example/auth" };
