import { EmailButton, EmailLayout, EmailText } from "./email-layout";

export function ResetPasswordEmail({ url }: { url: string }) {
    return (
        <EmailLayout
            preview="Choose a new password for Fastploy."
            heading="Reset your password"
            footer="The link works once and expires in one hour. If you did not ask for it, ignore this email."
        >
            <EmailText>Choose a new password for Fastploy.</EmailText>
            <EmailButton href={url}>Reset password</EmailButton>
        </EmailLayout>
    );
}

ResetPasswordEmail.PreviewProps = { url: "https://fastploy.example/auth/reset-password#token=preview" };
